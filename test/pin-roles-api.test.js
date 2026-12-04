const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const root = path.join(os.tmpdir(), `pin-api-${process.pid}`);
process.env.FRIDGE_DATA_DIR = path.join(root, 'fridges');
process.env.BOARD_DIRECTORY_PATH = path.join(root, 'boards.json');
process.env.FRIDGE_UPLOAD_DIR = path.join(root, 'uploads');
process.env.FRIDGE_SUPERADMIN_PIN = '00123456';
const { server } = require('../server');
let base;
async function req(url, method = 'GET', value, session, headers = {}) {
  const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(session ? { 'X-Fridge-Session': session } : {}), ...headers }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  return { status: response.status, body: await response.json(), headers: response.headers };
}
async function unlock(role = 'superadmin', boardId = 'test-board', pin) {
  const result = await req('/api/auth/unlock', 'POST', role === 'superadmin' ? { scope: 'instance', pin: pin || '00123456' } : { scope: 'board', boardId, role, pin: pin || (role === 'admin' ? '00234567' : '00345678') });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.session;
}
test.before(async () => { await fs.rm(root, { recursive: true, force: true }); await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(async () => { await new Promise((resolve) => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });

test('operator PIN unlock creates only plain-URL boards; legacy tokens do not grant rights', async () => {
  assert.equal((await req('/api/selfhost/boards', 'POST', { slug: 'test-board' })).status, 403);
  const session = await unlock();
  const result = await req('/api/selfhost/boards', 'POST', { slug: 'test-board', title: 'Test', adminPin: '00234567', editorMode: 'pin', editorPin: '00345678' }, session);
  assert.equal(result.status, 201);
  assert.equal(result.body.url, '/b/test-board');
  assert.equal(result.body.editToken, undefined);
  const read = await req('/api/boards/test-board');
  assert.equal(read.status, 200);
  assert.equal(JSON.stringify(read.body).includes('Pin'), false);
  const old = await req('/api/boards/test-board', 'PATCH', { opId: 'old', ops: [{ type: 'board.setTheme', theme: 'black' }] }, null, { 'X-Fridge-Edit-Token': 'abcdefghijklmnopqrstuvwxyz123456', 'X-Selfhost-Admin-Token': 'anything' });
  assert.equal(old.status, 403);
});

test('server enforces lock rights for collisions, updates, deletion, order and entire atomic batches', async () => {
  const admin = await unlock('admin');
  const editor = await unlock('editor');
  const patch = (ops, session) => req('/api/boards/test-board', 'PATCH', { opId: require('node:crypto').randomUUID(), ops }, session);
  let result = await patch([{ type: 'item.add', item: { id: 'locked-note', type: 'note', text: 'Protected', locked: true } }, { type: 'item.add', item: { id: 'open-note', type: 'note', text: 'Editable' } }], admin);
  assert.equal(result.status, 200);
  assert.equal(result.body.items[0].locked, true);
  for (const op of [
    { type: 'item.update', id: 'locked-note', patch: { text: 'changed', strokes: [] } },
    { type: 'item.delete', id: 'locked-note' },
    { type: 'item.bringToFront', id: 'locked-note' },
    { type: 'item.add', item: { id: 'locked-note', type: 'note', text: 'replacement' } },
    { type: 'item.add', item: { id: 'new-locked', type: 'note', locked: true } },
    { type: 'item.setLocked', id: 'open-note', locked: true },
    { type: 'item.update', id: 'open-note', patch: { locked: true, text: 'bad' } },
    { type: 'board.setTheme', theme: 'black' },
  ]) assert.equal((await patch([op], editor)).status, 403, JSON.stringify(op));
  result = await patch([{ type: 'item.update', id: 'open-note', patch: { text: 'must not persist' } }, { type: 'item.delete', id: 'locked-note' }], editor);
  assert.equal(result.status, 403);
  assert.equal((await req('/api/boards/test-board')).body.items.find((i) => i.id === 'open-note').text, 'Editable');
  assert.equal((await req('/api/boards/test-board', 'PUT', { items: [] }, editor)).status, 403);
  assert.equal((await req('/api/fridges/test-board', 'DELETE', undefined, admin)).status, 403);
  assert.equal((await patch([{ type: 'item.setLocked', id: 'locked-note', locked: false }], admin)).status, 200);
  assert.equal((await patch([{ type: 'item.update', id: 'locked-note', patch: { text: 'now editable' } }], editor)).status, 200);
});

test('admin whole-state duplicate identities fail atomically on canonical and legacy API routes', async () => {
  const admin = await unlock('admin');
  const before = (await req('/api/boards/test-board')).body;
  const file = path.join(root, 'fridges/test-board.json');
  const disk = await fs.readFile(file, 'utf8');
  for (const route of ['/api/boards/test-board', '/api/fridges/test-board']) {
    const result = await req(route, 'PUT', { ...before, items: [before.items[0], { ...before.items[0], text: 'replacement' }] }, admin);
    assert.equal(result.status, 400);
    assert.match(result.body.error, /id already exists/i);
    assert.deepEqual((await req('/api/boards/test-board')).body, before);
    assert.equal(await fs.readFile(file, 'utf8'), disk);
  }
});
