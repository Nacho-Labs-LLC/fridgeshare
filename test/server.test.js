const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const dataDir = path.join(os.tmpdir(), `fridge-server-test-${process.pid}`);
process.env.FRIDGE_DATA_DIR = path.join(dataDir, 'fridges');
process.env.BOARD_DIRECTORY_PATH = path.join(dataDir, 'boards.json');
process.env.FRIDGE_SUPERADMIN_PIN = '01234567';
const { server } = require('../server/index.js');
let baseUrl; let session;
async function request(url, method = 'GET', value, authenticated = true, headers = {}) {
  const response = await fetch(baseUrl + url, { method, headers: { 'Content-Type': 'application/json', ...(authenticated ? { 'X-Fridge-Session': session } : {}), ...headers }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  return { response, body: await response.json() };
}
const put = (id, value) => request(`/api/boards/${id}`, 'PUT', value);
const patch = (id, value) => request(`/api/boards/${id}`, 'PATCH', value);
test.before(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  session = (await request('/api/auth/unlock', 'POST', { scope: 'instance', pin: '01234567' }, false)).body.session;
  for (const slug of ['test-fridge', 'conflict-board', 'overwrite-board', 'patch-board', 'snapshot-fallback', 'patch-idempotent', 'too-many', 'too-large-photo', 'too-large-body', 'rate-limit-test', 'concurrent-board', 'note-size-board']) {
    const result = await request('/api/selfhost/boards', 'POST', { slug, adminPin: '12345678', editorMode: 'pin', editorPin: '23456789' });
    assert.equal(result.response.status, 201);
  }
});
test.after(async () => { await new Promise((resolve) => server.close(resolve)); await fs.rm(dataDir, { recursive: true, force: true }); });
test('writes require role authorization and cannot create unknown boards', async () => {
  assert.equal((await request('/api/boards/test-fridge', 'PUT', { items: [] }, false)).response.status, 403);
  assert.equal((await put('unknown-board', { items: [] })).response.status, 404);
});
test('authorized writes sanitize state and return security headers', async () => {
  const result = await put('test-fridge', { items: [{ id: 'test-note', type: 'note', text: 'hello', privatePin: 'secret' }] });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.revision, 1);
  assert.equal(result.body.items[0].text, 'hello');
  assert.equal(result.body.items[0].privatePin, undefined);
  assert.equal(result.body.editToken, undefined);
  assert.equal(result.response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(result.response.headers.get('content-security-policy'), /default-src 'self'/);
});
test('legacy fridge API shares state and security', async () => {
  assert.equal((await request('/api/fridges/test-fridge')).body.id, 'test-fridge');
  assert.equal((await request('/api/fridges/test-fridge', 'PUT', { items: [] }, false)).response.status, 403);
});
test('bootstrap returns named path and root context', async () => {
  const named = await request('/api/bootstrap?path=%2Fb%2Fkitchen-board');
  assert.equal(named.body.mode, 'selfhost'); assert.equal(named.body.boardId, 'kitchen-board');
  assert.equal(named.body.apiBase, '/api/boards'); assert.equal(named.body.capabilities.namedBoards, true);
  assert.equal((await request('/api/bootstrap?path=%2F')).body.boardId, '');
  assert.equal((await request('/api/bootstrap?path=bad')).response.status, 400);
});
test('stale PUT revisions conflict; explicit overwrite remains admin-only', async () => {
  assert.equal((await put('conflict-board', { baseRevision: 0, items: [] })).body.revision, 1);
  assert.equal((await put('conflict-board', { baseRevision: 0, items: [] })).response.status, 409);
  assert.equal((await put('conflict-board', { baseRevision: 1, items: [] })).body.revision, 2);
  const overwrite = await put('conflict-board', { baseRevision: 0, forceOverwrite: true, items: [{ type: 'note', text: 'overwrite' }] });
  assert.equal(overwrite.body.revision, 3); assert.equal(overwrite.body.items[0].text, 'overwrite');
});
test('patch updates merge independent edits, with filtered change polling', async () => {
  await put('patch-board', { items: [{ id: 'note-alpha', type: 'note', text: 'one' }, { id: 'emoji-beta', type: 'emoji', x: 0 }] });
  assert.equal((await patch('patch-board', { baseRevision: 1, opId: 'client-a:1', ops: [{ type: 'item.update', id: 'note-alpha', patch: { text: 'two' } }] })).body.revision, 2);
  assert.equal((await patch('patch-board', { baseRevision: 1, opId: 'client-b:1', ops: [{ type: 'item.update', id: 'emoji-beta', patch: { x: 80 } }] })).body.revision, 3);
  const loaded = (await request('/api/boards/patch-board')).body;
  assert.equal(loaded.items[0].text, 'two'); assert.equal(loaded.items[1].x, 80); assert.equal(loaded.changes, undefined);
  const changes = (await request('/api/boards/patch-board/changes?since=1')).body;
  assert.deepEqual(changes.changes.map((change) => change.opId), ['client-a:1', 'client-b:1']);
  assert.equal((await request('/api/boards/patch-board/changes?since=2')).body.changes.length, 1);
});
test('sticky note size limits hold for snapshot PUT, patch add and patch update; whiteboards are unaffected', async () => {
  const dims = (item) => [item.width, item.height];
  const saved = await put('note-size-board', { items: [
    { id: 'note-huge', type: 'note', width: 9000, height: 9000, text: 'x' },
    { id: 'note-tiny', type: 'note', width: 1, height: 1, text: 'y' },
    { id: 'board-wide', type: 'dryEraseBoard', width: 900, height: 700 },
  ] });
  assert.equal(saved.response.status, 200);
  const byId = (items) => Object.fromEntries(items.map((item) => [item.id, item]));
  let items = byId((await request('/api/boards/note-size-board')).body.items);
  assert.deepEqual(dims(items['note-huge']), [400, 400]);
  assert.deepEqual(dims(items['note-tiny']), [120, 100]);
  assert.deepEqual(dims(items['board-wide']), [900, 700]);

  let revision = saved.body.revision;
  const add = await patch('note-size-board', { baseRevision: revision, opId: 'size:1', ops: [{ type: 'item.add', item: { id: 'note-added', type: 'note', width: 99999, height: 2, text: '' } }] });
  assert.equal(add.response.status, 200); revision = add.body.revision;
  const update = await patch('note-size-board', { baseRevision: revision, opId: 'size:2', ops: [{ type: 'item.update', id: 'note-tiny', patch: { width: 100000, height: 10 } }, { type: 'item.update', id: 'board-wide', patch: { width: 640 } }] });
  assert.equal(update.response.status, 200);
  items = byId((await request('/api/boards/note-size-board')).body.items);
  assert.deepEqual(dims(items['note-added']), [400, 100]);
  assert.deepEqual(dims(items['note-tiny']), [400, 100]);
  assert.deepEqual(dims(items['board-wide']), [640, 700]);
  // Peers polling changes receive the clamped values, not the oversized patch.
  const changes = (await request(`/api/boards/note-size-board/changes?since=${revision}`)).body.changes;
  assert.deepEqual(changes[0].ops[0].patch, { width: 400, height: 100 });
});
test('change polling requests snapshot when PUT bypasses patch history', async () => {
  await put('snapshot-fallback', { items: [] }); await put('snapshot-fallback', { items: [{ type: 'note', text: 'two' }] });
  const result = (await request('/api/boards/snapshot-fallback/changes?since=1')).body;
  assert.equal(result.needsSnapshot, true); assert.equal(result.state.items[0].text, 'two');
});
test('patch operations are idempotent', async () => {
  const value = { opId: 'idempotent:1', ops: [{ type: 'item.add', item: { id: 'note-alpha', type: 'note', text: 'two' } }] };
  const first = await patch('patch-idempotent', value); const repeated = await patch('patch-idempotent', value);
  assert.equal(first.response.status, 200); assert.equal(repeated.body.duplicate, true); assert.equal(repeated.body.revision, first.body.revision);
});
test('concurrent patches survive bounded admission retries without losing independently added items', async () => {
  const values = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const operation = { opId: `parallel:${i}`, ops: [{ type: 'item.add', item: { id: `parallel-note-${i}`, type: 'note' } }] };
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await patch('concurrent-board', operation);
      if (result.response.status !== 503 || attempt === 4) return result;
      assert.equal(result.body.code, 'SERVER_BUSY');
      assert.equal(result.response.headers.get('Retry-After'), '1');
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }));
  assert.equal(values.every((value) => value.response.status === 200), true);
  const board = (await request('/api/boards/concurrent-board')).body;
  assert.equal(board.items.length, 12); assert.equal(board.revision, 12);
});
test('oversized item lists and photo data are rejected', async () => {
  assert.equal((await put('too-many', { items: Array.from({ length: 201 }, () => ({ type: 'emoji' })) })).response.status, 400);
  assert.equal((await put('too-large-photo', { items: [{ type: 'polaroid', src: `data:image/png;base64,${'a'.repeat(1500001)}` }] })).response.status, 400);
});
test('large request bodies return 413', async () => { assert.equal((await put('too-large-body', { items: [], padding: 'a'.repeat(4 * 1024 * 1024) })).response.status, 413); });
test('write rate limit is per client and board', async () => {
  let result;
  for (let i = 0; i < 61; i++) result = await put('rate-limit-test', { items: [] });
  assert.equal(result.response.status, 429);
});
test('static traversal and malformed URI components are blocked', async () => {
  assert.equal((await fetch(baseUrl + '/..%2Fpackage.json')).status, 403);
  assert.equal((await fetch(baseUrl + '/%E0%A4%A')).status, 404);
});
