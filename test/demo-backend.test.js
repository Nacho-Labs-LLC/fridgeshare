const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const repo = path.resolve(__dirname, '..');
let root; let demoRoot; let production; let child; let base;
async function start(extra = {}) {
  child = fork(path.join(__dirname, 'runtime/api-fixture.cjs'), [], { cwd: repo, env: { ...process.env, PORT: '0', FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: demoRoot, FRIDGE_DATA_DIR: path.join(production, 'fridges'), BOARD_DIRECTORY_PATH: path.join(production, 'boards.json'), FRIDGE_UPLOAD_DIR: path.join(production, 'uploads'), FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_RESET_MS: '1500', FRIDGE_SUPERADMIN_PIN: '00123456', ...extra }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let logs = ''; child.stderr.on('data', (chunk) => { logs += chunk; }); child.stdout.on('data', (chunk) => { logs += chunk; });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Demo startup timed out: ${logs}`)), 10000);
    child.once('message', (value) => { clearTimeout(timeout); resolve(value.port); });
    child.once('exit', (code) => { clearTimeout(timeout); reject(new Error(`Demo exited ${code}: ${logs}`)); });
  });
  base = `http://127.0.0.1:${port}`;
}
async function stop() { if (!child || child.exitCode !== null) return; const exited = new Promise((resolve) => child.once('exit', resolve)); child.kill(); await exited; }
async function req(url, method = 'GET', value) { const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) }); return { status: response.status, body: await response.json() }; }
test.before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'demo-backend-')); demoRoot = path.join(root, 'demo'); production = path.join(root, 'production');
  await fs.mkdir(path.join(production, 'uploads'), { recursive: true });
  await fs.writeFile(path.join(production, 'uploads/sentinel'), 'untouched');
  await start();
});
test.after(async () => { await stop(); if (root) await fs.rm(root, { recursive: true, force: true }); });
test('demo root resolves a real seeded open board with locked safe info links', async () => {
  const bootstrap = (await req('/api/bootstrap?path=/')).body;
  assert.equal(bootstrap.demo, true); assert.equal(bootstrap.boardId, 'demo-board');
  assert.ok(bootstrap.nextResetAt > Date.now()); assert.equal(typeof bootstrap.generation, 'string');
  const board = (await req('/api/boards/demo-board')).body;
  assert.equal(board.generation, bootstrap.generation); assert.equal(board.editorMode, 'open');
  assert.ok(board.items.filter((item) => item.locked).length >= 2);
  assert.ok(board.items.some((item) => !item.locked));
  assert.ok(board.items.find((item) => item.locked).link.startsWith('https://'));
  const html = await (await fetch(base + '/')).text(); assert.match(html, /app-fridge.js/);
  const denied = await req('/api/boards/demo-board', 'PATCH', { generation: board.generation, opId: 'locked:1', ops: [{ type: 'item.delete', id: board.items.find((i) => i.locked).id }] });
  assert.equal(denied.status, 403);
});
test('generation required for all demo writes and raw uploads', async () => {
  const value = { opId: 'stale:1', ops: [{ type: 'item.add', item: { id: 'test-open-note', type: 'note' } }] };
  assert.equal((await req('/api/boards/demo-board', 'PATCH', value)).body.code, 'DEMO_RESET');
  const upload = await fetch(base + '/api/selfhost/uploads?boardId=demo-board', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: await require("sharp")({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer() });
  assert.equal(upload.status, 409); assert.equal((await upload.json()).code, 'DEMO_RESET');
});
test('deadline persists on restart, expired startup resets seed and uploads without touching production', async () => {
  const initial = (await req('/api/bootstrap')).body;
  const added = await req('/api/boards/demo-board', 'PATCH', { generation: initial.generation, opId: 'demo:1', ops: [{ type: 'item.add', item: { id: 'visitor-note', type: 'note', text: 'visitor content' } }] });
  assert.equal(added.status, 200);
  const uploaded = await fetch(base + '/api/selfhost/uploads?boardId=demo-board', { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Fridge-Generation': initial.generation }, body: await require("sharp")({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer() });
  assert.equal(uploaded.status, 201); const asset = await uploaded.json();
  await stop(); await start();
  assert.equal((await req('/api/bootstrap')).body.nextResetAt, initial.nextResetAt);
  assert.equal((await req('/api/boards/demo-board')).body.items.some((item) => item.id === 'visitor-note'), true);
  await stop();
  await fs.writeFile(path.join(demoRoot, 'demo.json'), JSON.stringify({ generation: initial.generation, nextResetAt: Date.now() - 1 }));
  await start();
  const fresh = (await req('/api/bootstrap')).body;
  assert.notEqual(fresh.generation, initial.generation);
  assert.equal((await req('/api/boards/demo-board')).body.items.some((item) => item.id === 'visitor-note'), false);
  assert.equal((await fetch(base + asset.src)).status, 404);
  assert.equal(await fs.readFile(path.join(production, 'uploads/sentinel'), 'utf8'), 'untouched');
  const stale = await req('/api/fridges/demo-board', 'PATCH', { generation: initial.generation, opId: 'old:1', ops: [{ type: 'item.add', item: { id: 'old-note-1', type: 'note' } }] });
  assert.equal(stale.status, 409); assert.equal(stale.body.code, 'DEMO_RESET');
  assert.equal(stale.body.generation, fresh.generation);
  assert.equal(stale.body.nextResetAt, fresh.nextResetAt);
});
test('scheduled reset occurs without an intervening HTTP request', async () => {
  const before = JSON.parse(await fs.readFile(path.join(demoRoot, 'demo.json'), 'utf8'));
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, before.nextResetAt - Date.now()) + 150));
  const after = JSON.parse(await fs.readFile(path.join(demoRoot, 'demo.json'), 'utf8'));
  assert.notEqual(after.generation, before.generation);
});
test('scheduled reset and reads bypass incomplete bodies; delayed old-generation uploads cannot commit', async () => {
  const http = require('node:http');
  const before = (await req('/api/bootstrap')).body;
  let resolve;
  const done = new Promise((r) => { resolve = r; });
  const upload = http.request(base + '/api/selfhost/uploads?boardId=demo-board', { method: 'POST', headers: { 'Content-Length': '6', 'Content-Type': 'image/png', 'X-Fridge-Generation': before.generation } }, (response) => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
  upload.on('error', () => resolve('closed'));
  upload.write(Buffer.from([137]));
  try {
    await new Promise((r) => setTimeout(r, 30));
    const read = await Promise.race([req('/api/boards/demo-board'), new Promise((r) => setTimeout(() => r('blocked'), 300))]);
    assert.notEqual(read, 'blocked'); assert.equal(read.status, 200);
    await new Promise((r) => setTimeout(r, Math.max(0, before.nextResetAt - Date.now()) + 150));
    const after = JSON.parse(await fs.readFile(path.join(demoRoot, 'demo.json'), 'utf8'));
    assert.notEqual(after.generation, before.generation);
    upload.end(Buffer.from([80, 78, 71, 13, 10]));
    assert.equal(await done, 409);
    assert.deepEqual(await fs.readdir(path.join(demoRoot, 'uploads')).catch((error) => { if (error.code === 'ENOENT') return []; throw error; }), []);
  } finally { upload.destroy(); }
});

test('production defaults remain four hours and five minutes without explicit test configuration', async () => {
  await stop(); await fs.unlink(path.join(demoRoot, 'demo.json'));
  const before = Date.now();
  await start({ FRIDGE_TEST_CONFIG: '', FRIDGE_TEST_RESET_MS: '1', FRIDGE_TEST_IDLE_MS: '1' });
  const bootstrap = (await req('/api/bootstrap')).body;
  assert.ok(bootstrap.nextResetAt >= before + 14400000);
  assert.ok(bootstrap.nextResetAt <= Date.now() + 14400000);
  assert.equal((await req('/api/auth/session?boardId=demo-board')).body.access.idleTimeoutMs, 300000);
});
test('demo configuration rejects missing or overlapping roots before touching production', async () => {
  const { spawnSync } = require('node:child_process');
  for (const demoPath of ['', production, repo, '/']) {
    const probe = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(repo, 'apps/selfhost/server'))})`], { cwd: repo, env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: demoPath, FRIDGE_DATA_DIR: path.join(production, 'fridges') }, encoding: 'utf8' });
    assert.notEqual(probe.status, 0, demoPath);
  }
  assert.equal(await fs.readFile(path.join(production, 'uploads/sentinel'), 'utf8'), 'untouched');
});
