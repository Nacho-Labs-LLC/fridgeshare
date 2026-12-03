const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const testDir = path.join(os.tmpdir(), `fridge-admin-test-${process.pid}`);
process.env.FRIDGE_DATA_DIR = path.join(testDir, 'fridges');
process.env.BOARD_DIRECTORY_PATH = path.join(testDir, 'boards.json');
process.env.FRIDGE_SUPERADMIN_PIN = '00123456';
const { server } = require('../server/index.js');
let base; let instance; let admin; let editor;
async function req(url, method = 'GET', value, session, extra = {}) {
  const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(session ? { 'X-Fridge-Session': session } : {}), ...extra }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  return { status: response.status, body: await response.json(), headers: response.headers };
}
async function unlock(role, pin, boardId = 'admin-board') {
  return req('/api/auth/unlock', 'POST', role === 'superadmin' ? { scope: 'instance', pin } : { scope: 'board', boardId, role, pin });
}
test.before(async () => {
  await fs.rm(testDir, { recursive: true, force: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`;
  instance = (await unlock('superadmin', '00123456')).body.session;
  for (const slug of ['admin-board', 'other-board']) assert.equal((await req('/api/selfhost/boards', 'POST', { slug, title: 'Private', adminPin: '00234567', editorMode: 'pin', editorPin: '00345678' }, instance)).status, 201);
  admin = (await unlock('admin', '00234567')).body.session;
  editor = (await unlock('editor', '00345678')).body.session;
});
test.after(async () => { await new Promise((resolve) => server.close(resolve)); await fs.rm(testDir, { recursive: true, force: true }); });
test('only superadmin creates/deletes boards, including both API aliases', async () => {
  for (const session of [undefined, admin, editor]) {
    assert.equal((await req('/api/selfhost/boards', 'POST', { slug: 'forbidden-board' }, session)).status, 403);
    for (const api of ['boards', 'fridges', 'selfhost/boards']) assert.equal((await req(`/api/${api}/other-board`, 'DELETE', undefined, session)).status, 403);
  }
  assert.equal((await req('/api/boards/other-board/settings', 'GET', undefined, admin)).status, 403);
  assert.equal((await req('/api/selfhost/boards/other-board', 'DELETE', undefined, instance)).status, 200);
  assert.equal((await req('/api/boards/other-board')).status, 404);
});
test('directory and state never expose credentials or authenticated URLs', async () => {
  for (const session of [undefined, instance, admin]) {
    const result = await req('/api/selfhost/boards', 'GET', undefined, session);
    assert.equal(result.status, 200);
    const board = result.body.boards.find((b) => b.slug === 'admin-board');
    assert.equal(board.url, '/b/admin-board'); assert.equal(board.editUrl, undefined);
    assert.doesNotMatch(JSON.stringify(result.body), /00123456|00234567|00345678|scrypt|editToken/);
  }
  const disk = JSON.parse(await fs.readFile(path.join(testDir, 'fridges/admin-board.json')));
  assert.equal(disk.adminPin, undefined); assert.equal(disk.editToken, undefined);
  assert.equal((await fs.stat(path.join(testDir, '.pin-credentials.json'))).mode & 0o777, 0o600);
});
test('only board admins change settings; editor mode changes revoke editor sessions', async () => {
  assert.equal((await req('/api/boards/admin-board/settings', 'PATCH', { title: 'bad' }, editor)).status, 403);
  assert.equal((await req('/api/boards/admin-board/settings', 'PATCH', { editorPin: 12345678 }, admin)).status, 400);
  assert.equal((await req('/api/boards/admin-board/settings', 'PATCH', { title: 'New title', editorMode: 'open' }, admin)).status, 200);
  const open = (await req('/api/auth/session?boardId=admin-board', 'GET', undefined, editor)).body.access;
  assert.equal(open.role, 'editor'); assert.equal(open.expiresAt, null); assert.equal(open.capabilities.manageBoard, false);
  assert.equal((await req('/api/boards/admin-board/settings', 'PATCH', { editorMode: 'pin', editorPin: '00456789' }, admin)).status, 200);
  const revoked = (await req('/api/auth/session?boardId=admin-board', 'GET', undefined, editor)).body.access;
  assert.equal(revoked.role, 'viewer'); assert.equal(revoked.capabilities.editItems, false);
  editor = (await unlock('editor', '00456789')).body.session;
  assert.equal((await req('/api/auth/session?boardId=admin-board', 'GET', undefined, editor)).body.access.role, 'editor');
});
test('admin PIN rotation requires current PIN and revokes admin sessions, not superadmin', async () => {
  assert.equal((await req('/api/boards/admin-board/admin-pin', 'PUT', { currentPin: '00000000', newPin: '00567890' }, admin)).status, 403);
  assert.equal((await req('/api/boards/admin-board/admin-pin', 'PUT', { currentPin: '00234567', newPin: '00567890' }, admin)).status, 200);
  assert.equal((await req('/api/auth/session?boardId=admin-board', 'GET', undefined, admin)).body.access.role, 'viewer');
  assert.equal((await req('/api/auth/session?boardId=admin-board', 'GET', undefined, instance)).body.access.role, 'superadmin');
  admin = (await unlock('admin', '00567890')).body.session;
  assert.equal(typeof admin, 'string');
});
test('sessions work only in X-Fridge-Session; signout revokes, cookies and URL do not authorize', async () => {
  const read = await req('/api/auth/session?boardId=admin-board', 'GET', undefined, admin);
  assert.equal(read.headers.get('set-cookie'), null);
  for (const extra of [{ Cookie: `session=${admin}` }, { Authorization: `Bearer ${admin}` }]) assert.equal((await req('/api/boards/admin-board/settings', 'GET', undefined, undefined, extra)).status, 403);
  assert.equal((await req(`/api/boards/admin-board/settings?session=${admin}`)).status, 403);
  assert.equal((await req('/api/auth/signout', 'POST', {}, admin)).status, 200);
  const revoked = await req('/api/boards/admin-board/settings', 'GET', undefined, admin);
  assert.equal(revoked.status, 401);
  assert.equal(revoked.body.code, 'SESSION_EXPIRED');
});
test('instance PIN rotation revokes instance sessions and requires current PIN', async () => {
  assert.equal((await req('/api/instance/pin', 'PUT', { currentPin: '00000000', newPin: '00678901' }, instance)).status, 403);
  assert.equal((await req('/api/instance/pin', 'PUT', { currentPin: '00123456', newPin: '00678901' }, instance)).status, 200);
  assert.equal((await req('/api/auth/session', 'GET', undefined, instance)).body.access.capabilities.manageInstance, false);
  const result = await unlock('superadmin', '00678901'); assert.equal(result.status, 200);
});
