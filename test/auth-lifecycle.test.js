const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const root = path.join(os.tmpdir(), `auth-lifecycle-${process.pid}`);
process.env.FRIDGE_DATA_DIR = path.join(root, 'fridges');
process.env.BOARD_DIRECTORY_PATH = path.join(root, 'boards.json');
process.env.FRIDGE_SUPERADMIN_PIN = '00001234';
process.env.FRIDGE_TEST_CONFIG = '1';
process.env.FRIDGE_TEST_IDLE_MS = '400';
const { server } = require('../server');
let base;
async function req(url, method = 'GET', body, session, headers = {}) {
  const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(session ? { 'X-Fridge-Session': session } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() };
}
async function unlock() { const result = await req('/api/auth/unlock', 'POST', { scope: 'board', boardId: 'idle-board', role: 'admin', pin: '00005678' }); assert.equal(result.status, 200); return result.body; }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
test.before(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`;
  const superadmin = (await req('/api/auth/unlock', 'POST', { scope: 'instance', pin: '00001234' })).body.session;
  assert.equal((await req('/api/selfhost/boards', 'POST', { slug: 'idle-board', adminPin: '00005678', editorMode: 'pin', editorPin: '00009012' }, superadmin)).status, 201);
});
test.after(async () => { await new Promise((resolve) => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });
test('GET session and change polling do not renew the idle deadline', async () => {
  const { session, access } = await unlock();
  await wait(150);
  for (const url of ['/api/auth/session?boardId=idle-board', '/api/boards/idle-board', '/api/fridges/idle-board/changes']) assert.equal((await req(url, 'GET', undefined, session)).status, 200);
  assert.equal((await req('/api/auth/session?boardId=idle-board', 'GET', undefined, session)).body.access.expiresAt, access.expiresAt);
  await wait(Math.max(0, access.expiresAt - Date.now()) + 30);
  const expired = await req('/api/auth/session?boardId=idle-board', 'GET', undefined, session);
  assert.equal(expired.body.access.role, 'viewer'); assert.equal(expired.body.access.expiresAt, null);
  assert.equal((await req('/api/auth/activity', 'POST', { boardId: 'idle-board' }, session)).body.access.role, 'viewer');
});
test('only explicit POST activity renews live sessions; ordinary writes do not', async () => {
  const { session, access } = await unlock(); await wait(120);
  const renewed = (await req('/api/auth/activity', 'POST', { boardId: 'idle-board' }, session)).body.access;
  assert.ok(renewed.expiresAt > access.expiresAt);
  await wait(80);
  assert.equal((await req('/api/boards/idle-board', 'PATCH', { opId: 'activity:1', ops: [{ type: 'item.add', item: { id: 'idle-note', type: 'note' } }] }, session)).status, 200);
  assert.equal((await req('/api/auth/session?boardId=idle-board', 'GET', undefined, session)).body.access.expiresAt, renewed.expiresAt);
});
test('PIN string validation and pre-KDF throttling cannot be bypassed using spoofed forwarded headers', async () => {
  for (const pin of [12345678, '1234567', '123456789', ' 12345678', '１２３４５６７８']) assert.equal((await req('/api/auth/unlock', 'POST', { scope: 'instance', pin })).status, 400);
  const blocked = await req('/api/auth/unlock', 'POST', { scope: 'instance', pin: '00001234' }, undefined, { 'X-Forwarded-For': '1.2.3.4' });
  assert.equal(blocked.status, 429);
  await unlock(); // A known lower-scope PIN must not reset instance guessing limits.
  assert.equal((await req('/api/auth/unlock', 'POST', { scope: 'instance', pin: '00001234' })).status, 429);
});
