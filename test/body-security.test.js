const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const root = path.join(os.tmpdir(), `body-security-${process.pid}`);
process.env.FRIDGE_DATA_DIR = path.join(root, 'fridges');
process.env.BOARD_DIRECTORY_PATH = path.join(root, 'boards.json');
process.env.FRIDGE_UPLOAD_DIR = path.join(root, 'uploads');
process.env.FRIDGE_SUPERADMIN_PIN = '00001234';
process.env.FRIDGE_TEST_CONFIG = '1';
process.env.FRIDGE_TEST_IDLE_MS = '350';
process.env.FRIDGE_TEST_BODY_MS = '900';
process.env.FRIDGE_TRUST_PROXY = '1';
process.env.FRIDGE_TRUSTED_PROXIES = '127.0.0.1';
const { server } = require('../server');
let base;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function req(url, method = 'GET', body, session, ip) {
  const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(session ? { 'X-Fridge-Session': session } : {}), ...(ip ? { 'X-Forwarded-For': ip } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() };
}
async function unlock(role = 'superadmin') {
  const result = await req('/api/auth/unlock', 'POST', role === 'superadmin' ? { scope: 'instance', pin: '00001234' } : { scope: 'board', boardId: 'slow-board', role, pin: role === 'admin' ? '00005678' : '00009012' });
  assert.equal(result.status, 200); return result.body;
}
function slow(url, method = 'POST', session, body = Buffer.from('{}'), headers = {}) {
  let resolve;
  const done = new Promise((r) => { resolve = r; });
  const request = http.request(base + url, { method, headers: { 'Content-Length': body.length, ...(session ? { 'X-Fridge-Session': session } : {}), ...headers } }, (response) => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
  request.on('error', () => resolve('closed'));
  request.write(body.subarray(0, 1));
  return { request, done, finish: () => request.end(body.subarray(1)) };
}
test.before(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  const { session } = await unlock();
  for (const slug of ['slow-board', 'guess-board']) assert.equal((await req('/api/selfhost/boards', 'POST', { slug, adminPin: '00005678', editorMode: 'pin', editorPin: '00009012' }, session)).status, 201);
});
test('credential-wide PIN limits survive client IP rotation and also cover PIN changes', async () => {
  for (let i = 0; i < 20; i++) {
    const result = await req('/api/auth/unlock', 'POST', { scope: 'board', boardId: 'guess-board', role: 'admin', pin: '99999999' }, undefined, `198.51.100.${i + 1}`);
    assert.equal(result.status, 403);
  }
  const blocked = await req('/api/auth/unlock', 'POST', { scope: 'board', boardId: 'guess-board', role: 'admin', pin: '00005678' }, undefined, '203.0.113.1');
  assert.equal(blocked.status, 429); assert.equal(blocked.body.code, 'PIN_RATE_LIMITED');
  const { session } = await unlock();
  assert.equal((await req('/api/boards/guess-board/admin-pin', 'PUT', { currentPin: '00005678', newPin: '12345678' }, session, '203.0.113.2')).status, 429);
  await unlock('editor');
});

test.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await fs.rm(root, { recursive: true, force: true }); });
async function diskSnapshot(dir = root) {
  const files = {};
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const filename = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(files, await diskSnapshot(filename));
    else files[path.relative(root, filename)] = (await fs.readFile(filename)).toString('base64');
  }
  return files;
}
for (const [role, url, method, input, headers] of [
  ['editor', '/api/boards/slow-board', 'PATCH', { opId: 'expired:1', ops: [{ type: 'item.add', item: { id: 'expired-note', type: 'note' } }] }],
  ['admin', '/api/boards/slow-board', 'PUT', { theme: 'classic-white', items: [] }],
  ['editor', '/api/selfhost/uploads?boardId=slow-board', 'POST', Buffer.from([137, 80, 78, 71, 13, 10]), { 'Content-Type': 'image/png' }],
  ['admin', '/api/boards/slow-board/settings', 'PATCH', { title: 'Expired edit', editorPin: '12345678' }],
  ['admin', '/api/boards/slow-board/admin-pin', 'PUT', { currentPin: '00005678', newPin: '12345678' }],
  ['superadmin', '/api/selfhost/boards', 'POST', { slug: 'expired-board', adminPin: '12345678', editorMode: 'open' }],
  ['superadmin', '/api/instance/pin', 'PUT', { currentPin: '00001234', newPin: '12345678' }],
]) test(`expired ${role} body cannot commit ${method} ${url}`, async () => {
  const { session, access } = await unlock(role);
  const before = await diskSnapshot();
  const pending = slow(url, method, session, Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input)), headers);
  try {
    await wait(Math.max(0, access.expiresAt - Date.now()) + 40);
    pending.finish();
    assert.equal(await pending.done, 401);
    assert.deepEqual(await diskSnapshot(), before, 'expired request must not alter state, credentials or upload files');
  } finally { pending.request.destroy(); }
});

test('incomplete unauthenticated body cannot block reads or signout', async () => {
  const pending = slow('/api/auth/unlock');
  try {
    await wait(40);
    const result = await Promise.race([req('/api/boards/slow-board'), wait(250).then(() => 'blocked')]);
    assert.notEqual(result, 'blocked'); assert.equal(result.status, 200);
    assert.equal((await req('/api/auth/signout', 'POST')).status, 200);
  } finally { pending.request.destroy(); }
});
test('trickled bytes cannot extend the absolute body deadline', async () => {
  const pending = slow('/api/auth/unlock', 'POST', undefined, Buffer.alloc(100));
  const interval = setInterval(() => pending.request.write(' '), 70);
  try { assert.notEqual(await Promise.race([pending.done, wait(1300).then(() => 'still-open')]), 'still-open'); }
  finally { clearInterval(interval); pending.request.destroy(); }
});
