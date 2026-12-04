const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');

test('public demo requires the validated upload path for inline photo additions, updates and replacements', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fridge-demo-ingress-'));
  const pin = String(crypto.randomInt(10000000, 100000000));
  let child;
  try {
    child = fork(path.join(__dirname, 'runtime/api-fixture.cjs'), {
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: dir, FRIDGE_SUPERADMIN_PIN: pin },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const base = await new Promise((resolve, reject) => {
      child.once('message', ({ port }) => resolve(`http://127.0.0.1:${port}`));
      child.once('error', reject); child.once('exit', code => reject(new Error(`Fixture exited ${code}`)));
    });
    const read = () => fetch(`${base}/api/boards/demo-board`).then(r => r.json());
    const initial = await read();
    const diskPath = path.join(dir, 'fridges/demo-board.json');
    const diskBefore = await fs.readFile(diskPath, 'utf8');
    const inline = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1sAAAAASUVORK5CYII=';
    const photo = initial.items.find(item => item.type === 'polaroid' && !item.locked);
    assert.ok(photo);
    for (const alias of ['boards', 'fridges']) {
      for (const ops of [
        [{ type: 'item.add', item: { id: 'inline-photo', type: 'polaroid', x: 300, y: 300, src: inline } }],
        [{ type: 'item.update', id: photo.id, patch: { src: inline } }],
        [
          { type: 'item.add', item: { id: 'inline-photo', type: 'polaroid', x: 300, y: 300, src: photo.src } },
          { type: 'item.update', id: 'inline-photo', patch: { src: inline.replace('data:', 'DATA:') } },
        ],
      ]) {
        const response = await fetch(`${base}/api/${alias}/demo-board`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ generation: initial.generation, opId: crypto.randomUUID(), ops }),
        });
        assert.equal(response.status, 415);
        assert.equal((await response.json()).code, 'INLINE_IMAGES_DISABLED');
        assert.deepEqual(await read(), initial);
        assert.equal(await fs.readFile(diskPath, 'utf8'), diskBefore);
      }
    }
    const unlocked = await fetch(`${base}/api/auth/unlock`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'instance', pin }) });
    const { session } = await unlocked.json(); assert.ok(session);
    const replacement = await fetch(`${base}/api/boards/demo-board`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Fridge-Session': session },
      body: JSON.stringify({ ...initial, items: initial.items.map(item => item.id === photo.id ? { ...item, src: inline } : item) }),
    });
    assert.equal(replacement.status, 415);
    assert.equal((await replacement.json()).code, 'INLINE_IMAGES_DISABLED');
    assert.deepEqual(await read(), initial);
    assert.equal(await fs.readFile(diskPath, 'utf8'), diskBefore);
  } finally {
    if (child && child.exitCode === null) {
      const done = new Promise(resolve => child.once('exit', resolve)); child.kill(); await done;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});
