const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const root = path.join(os.tmpdir(), `api-contract-${process.pid}`);
process.env.FRIDGE_DATA_DIR = path.join(root, 'fridges');
process.env.BOARD_DIRECTORY_PATH = path.join(root, 'boards.json');
process.env.FRIDGE_UPLOAD_DIR = path.join(root, 'uploads');
process.env.FRIDGE_SUPERADMIN_PIN = '00123456';
process.env.FRIDGE_TEST_CONFIG = '1';
process.env.FRIDGE_TEST_IDLE_MS = '1000';
const { server } = require('../apps/selfhost/server');
let base;
async function req(url, method = 'GET', value, session) {
  const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(session === undefined ? {} : { 'X-Fridge-Session': session }) }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  const raw = await response.text();
  return { status: response.status, body: JSON.parse(raw), raw, headers: response.headers };
}
function error(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.equal(result.body.code, code);
  assert.equal(typeof result.body.error, 'string');
  assert.ok(result.body.error.length);
}
async function unlock(role = 'superadmin') {
  const result = await req('/api/auth/unlock', 'POST', role === 'superadmin' ? { scope: 'instance', pin: '00123456' } : { scope: 'board', boardId: 'open-board', role, pin: role === 'admin' ? '00234567' : '00345678' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.session;
}
const patch = (ops, session, board = 'open-board') => req(`/api/boards/${board}`, 'PATCH', { opId: crypto.randomUUID(), ops }, session);
test.before(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const session = await unlock();
  for (const editorMode of ['open', 'pin']) {
    const result = await req('/api/selfhost/boards', 'POST', { slug: `${editorMode}-board`, adminPin: '00234567', editorMode, editorPin: '00345678' }, session);
    assert.equal(result.status, 201);
  }
});
test.after(async () => { await new Promise((resolve) => server.close(resolve)); await fs.rm(root, { recursive: true, force: true }); });

test('exception messages remain JSON data, never HTML, and internal details stay private', async () => {
  const { FileBoardStore } = require('../apps/selfhost/file-board-store');
  const original = FileBoardStore.prototype.read;
  const messages = [
    '<img src=x onerror="alert(1)"> & exception detail',
    '</script><ScRiPt>alert(1)</ScRiPt><!-- &lt;svg/onload=alert(2)&gt;',
    'Ordinary text: "quotes", \'apostrophe\', \\backslash, literal \\u003c, café 🧊\nnext line',
  ];
  try {
    for (const message of messages) for (const statusCode of [400, undefined]) {
      FileBoardStore.prototype.read = async () => { throw Object.assign(new Error(message), { statusCode, retryAfter: 7 }); };
      const result = await req('/api/boards/open-board');
      assert.equal(result.status, statusCode || 500);
      assert.equal(result.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.equal(result.headers.get('cache-control'), 'no-store');
      assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(result.headers.get('retry-after'), '7');
      assert.match(result.headers.get('content-security-policy'), /object-src 'none'/);
      assert.doesNotMatch(result.raw, /[<>&]/, 'HTML-sensitive characters must be JSON Unicode escapes on the wire');
      if (statusCode && message.startsWith('<img')) {
        assert.ok(result.raw.includes('\\u003cimg'));
        assert.ok(result.raw.includes('\\u003e'));
        assert.ok(result.raw.includes('\\u0026'));
      }
      assert.deepEqual(result.body, { error: statusCode ? message : 'Internal server error.', code: statusCode ? 'INVALID_REQUEST' : 'INTERNAL_ERROR' });
    }
  } finally { FileBoardStore.prototype.read = original; }
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
});

test('API duplicate additions reject unlocked/admin/same-batch/normalized collisions without writes', async () => {
  const admin = await unlock('admin');
  assert.equal((await patch([{ type: 'item.add', item: { id: 'original-note', type: 'note', text: 'original' } }, { type: 'item.add', item: { type: 'emoji' } }], admin)).status, 200);
  for (const session of [undefined, admin]) {
    for (const additions of [
      [{ id: 'original-note', type: 'note', text: 'replacement' }],
      [{ type: 'emoji' }],
      [{ id: 'batch-duplicate', type: 'note' }, { id: 'batch-duplicate', type: 'note' }],
      [{ type: 'note' }, { type: 'note' }],
    ]) {
      const before = (await req('/api/boards/open-board')).body;
      error(await patch([{ type: 'item.update', id: 'original-note', patch: { text: 'must roll back' } }, ...additions.map((item) => ({ type: 'item.add', item }))], session), 400, 'INVALID_REQUEST');
      assert.deepEqual((await req('/api/boards/open-board')).body, before);
    }
  }
});

test('API errors consistently identify forbidden, locked, invalid, conflict, missing and method failures', async () => {
  error(await req('/api/selfhost/boards', 'POST', {}), 403, 'FORBIDDEN');
  error(await patch([{ type: 'item.add', item: { id: 'denied-note', type: 'note' } }], undefined, 'pin-board'), 403, 'FORBIDDEN');
  const admin = await unlock('admin');
  assert.equal((await patch([{ type: 'item.add', item: { id: 'protected-note', type: 'note', locked: true } }], admin)).status, 200);
  for (const op of [{ type: 'item.delete', id: 'protected-note' }, { type: 'item.add', item: { id: 'protected-note', type: 'note' } }]) error(await patch([op]), 403, 'ITEM_LOCKED');
  error(await patch([{ type: 'item.add', item: { id: 'protected-note', type: 'note' } }], admin), 400, 'INVALID_REQUEST');
  error(await patch([{ type: 'board.setTheme', theme: 'black' }]), 403, 'FORBIDDEN');
  error(await patch([{ type: 'unsupported' }]), 400, 'INVALID_REQUEST');
  error(await req('/api/boards/open-board', 'PUT', { baseRevision: 0, items: [] }, admin), 409, 'REVISION_CONFLICT');
  error(await req('/api/boards/missing-board'), 404, 'NOT_FOUND');
  error(await req('/api/boards/open-board', 'POST', {}), 405, 'METHOD_NOT_ALLOWED');
});

test('invalid and expired explicit sessions require renewal while anonymous open editing remains allowed', async () => {
  const admin = await unlock('admin');
  const access = (await req('/api/auth/session?boardId=open-board', 'GET', undefined, admin)).body.access;
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, access.expiresAt - Date.now()) + 30));
  const before = (await req('/api/boards/open-board')).body;
  for (const session of [admin, 'invalid-session', '']) {
    error(await patch([{ type: 'item.delete', id: 'original-note' }], session), 401, 'SESSION_EXPIRED');
    error(await req('/api/boards/open-board/settings', 'PATCH', { title: 'changed' }, session), 401, 'SESSION_EXPIRED');
    error(await req('/api/selfhost/boards', 'POST', {}, session), 401, 'SESSION_EXPIRED');
    error(await req('/api/boards/open-board', 'PUT', { items: [] }, session), 401, 'SESSION_EXPIRED');
    error(await req('/api/selfhost/uploads?boardId=open-board', 'POST', {}, session), 401, 'SESSION_EXPIRED');
    error(await patch([{ type: 'item.delete', id: 'original-note' }], session, 'pin-board'), 401, 'SESSION_EXPIRED');
    assert.equal((await req('/api/auth/session?boardId=open-board', 'GET', undefined, session)).body.access.role, 'editor');
    assert.equal((await req('/api/auth/signout', 'POST', {}, session)).status, 200);
    assert.equal((await req('/api/auth/signout', 'POST', {}, session)).status, 200);
  }
  assert.deepEqual((await req('/api/boards/open-board')).body, before);
  assert.equal((await patch([{ type: 'item.update', id: 'original-note', patch: { text: 'anonymous edit' } }])).status, 200);
});

test('PIN throttles have stable codes and Retry-After on unlock and PIN changes', async () => {
  const admin = await unlock('admin');
  for (let i = 0; i < 5; i++) error(await req('/api/boards/open-board/admin-pin', 'PUT', { currentPin: '99999999', newPin: '12345678' }, admin), 403, 'FORBIDDEN');
  const change = await req('/api/boards/open-board/admin-pin', 'PUT', {}, admin);
  error(change, 429, 'PIN_RATE_LIMITED');
  assert.match(change.headers.get('retry-after'), /^[1-9]\d*$/);
  for (let i = 0; i < 5; i++) error(await req('/api/auth/unlock', 'POST', { scope: 'instance', pin: '99999999' }), 403, 'FORBIDDEN');
  const blocked = await req('/api/auth/unlock', 'POST', { scope: 'instance', pin: '00123456' });
  error(blocked, 429, 'PIN_RATE_LIMITED');
  assert.match(blocked.headers.get('retry-after'), /^[1-9]\d*$/);
});
