const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { applyBoardOps, publicBoardState } = require('../core/board-state');
const { FileBoardStore } = require('../apps/selfhost/file-board-store');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'reload-ops-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new FileBoardStore({ dataDir: root });
  await store.write('reload-board', { revision: 0, theme: 'classic-white', items: [] });
  const session = new Map(), requests = [];
  let loseResponse = false;
  async function fetch(url, options) {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    const before = await store.read('reload-board');
    const result = applyBoardOps(before.value, payload);
    assert.equal(result.ok, true, result.error);
    assert.equal((await store.write('reload-board', result.value)).ok, true);
    if (loseResponse) { loseResponse = false; throw new Error('acknowledgement lost after commit'); }
    return { ok: true, json: async () => publicBoardState(result.value) };
  }
  async function page() {
    const window = { setTimeout: () => 1, clearTimeout() {}, FridgeBounds: { createBounds: () => ({}) } };
    const context = vm.createContext({ window, crypto: webcrypto, fetch, Uint8Array,
      sessionStorage: { getItem: k => session.get(k), setItem: (k, v) => session.set(k, v) },
      requestAnimationFrame() {} });
    for (const file of ['fridge-themes.js', 'fridge-storage.js', 'fridge-canvas.js']) {
      vm.runInContext(await fs.readFile(path.join(__dirname, '../src', file), 'utf8'), context);
    }
    window.FridgeTouch = class {};
    // Isolate DOM/rendering only: constructor identity, queue, flush, and storage are real.
    const proto = window.FridgeCanvas.prototype;
    for (const method of ['handleResize', 'addEvents', 'setupControls', 'loadOrSeed',
      'acknowledgeEditSnapshots', 'tryApplyDeferredRemoteState', 'showToast', 'updateBoardBounds']) proto[method] = () => {};
    const handleSaveError = proto.handleSaveError;
    proto.handleSaveError = function (error, version) { this.saveError = error; return handleSaveError.call(this, error, version); };
    proto.updateModePill = function (value) { this.status = value; };
    const persistence = new window.FridgeStorage.BoardPersistence({ boardId: 'reload-board' });
    const client = new window.FridgeCanvas({ getContext: () => ({}) }, { mode: 'remote', persistence,
      access: { capabilities: { editItems: true, manageBoard: true, manageLocks: true } } });
    client.lastSeenRevision = (await store.read('reload-board')).value.revision;
    return client;
  }
  async function delayResponse(client, error) {
    const saveOps = client.persistence.saveOps.bind(client.persistence);
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    client.persistence.saveOps = async batch => {
      client.persistence.saveOps = saveOps;
      const result = await saveOps(batch);
      started();
      await gate;
      if (error) throw error;
      return result;
    };
    return { ready, release };
  }
  return { page, requests, store, delayResponse, loseNextResponse() { loseResponse = true; },
    async disk() { return (await new FileBoardStore({ dataDir: root }).read('reload-board')).value; } };
}

const add = (id, text) => ({ type: 'item.add', item: { id, type: 'note', x: 0, y: 0, width: 176, height: 176, text } });

test('same-tab reload keeps client identity but persists a distinct first operation', async t => {
  const f = await fixture(t);
  const first = await f.page();
  first.recordLocalOp(add('before-reload', 'before'));
  await first.flushPatchOps();
  assert.equal(first.status, 'Saved', first.saveError?.stack);
  const reloaded = await f.page();
  assert.equal(reloaded.clientId, first.clientId);
  reloaded.recordLocalOp(add('after-reload', 'after'));
  await reloaded.flushPatchOps();
  assert.equal(reloaded.status, 'Saved');
  assert.deepEqual((await f.disk()).items.map(item => item.text), ['before', 'after'],
    'Saved must mean the post-reload edit actually reached disk');
  assert.notEqual(f.requests[0].opId, f.requests[1].opId);
  const disk = await f.disk();
  const replay = applyBoardOps(disk, f.requests[1]);
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.value.revision, disk.revision);
  assert.deepEqual(replay.value.items, disk.items);
});

test('lost acknowledgement retries identical batch before separately queued newer edits', async t => {
  const f = await fixture(t);
  const client = await f.page();
  const op = add('original', 'once');
  client.recordLocalOp(op);
  f.loseNextResponse();
  await client.flushPatchOps();
  assert.equal(client.hasUnsavedLocalChanges, true);
  op.item.text = 'mutated after send';
  client.recordLocalOp(add('newer', 'next'));
  await client.flushPatchOps();
  assert.deepEqual(f.requests[1], f.requests[0], 'retry must preserve both ID and entire payload');
  assert.notEqual(f.requests[2].opId, f.requests[0].opId);
  const disk = await f.disk();
  assert.equal(disk.revision, 2);
  assert.deepEqual(disk.items.map(item => item.text), ['once', 'next']);
  assert.equal(client.status, 'Saved');
  assert.equal(client.hasUnsavedLocalChanges, false);
});

test('lost acknowledgement can retry without any new edit queued', async t => {
  const f = await fixture(t);
  const client = await f.page();
  client.recordLocalOp(add('original', 'once'));
  f.loseNextResponse();
  await client.flushPatchOps();
  assert.equal(client.pendingPatchOps.length, 0);
  await client.flushPatchOps();
  assert.deepEqual(f.requests[1], f.requests[0]);
  assert.equal((await f.disk()).revision, 1);
  assert.equal(client.status, 'Saved');
});

test('discarding pending writes also retires the unacknowledged batch', async t => {
  const f = await fixture(t);
  const client = await f.page();
  client.recordLocalOp(add('original', 'once'));
  f.loseNextResponse();
  await client.flushPatchOps();
  client.touch.cancel = () => {};
  client._abortEditModes = () => {};
  client.discardPendingWrites();
  await client.flushPatchOps();
  assert.equal(f.requests.length, 1, 'discarded operations must not be retried');
  assert.equal(client.pendingPatchBatch, null);
  assert.equal(client.hasPendingLocalSave, false);
});

for (const staleError of [null, new Error('old acknowledgement lost'), Object.assign(new Error('old access denied'), { status: 403 }),
  Object.assign(new Error('old reset'), { status: 409, body: { code: 'DEMO_RESET' } })]) {
  test(`discarded in-flight ${staleError ? staleError.status || 'transport error' : 'success'} drains fresh allowed edits after releasing its lock`, async t => {
    const f = await fixture(t);
    const client = await f.page();
    client.touch.cancel = () => {};
    client._abortEditModes = () => {};
    const acknowledgements = [];
    client.acknowledgeEditSnapshots = state => acknowledgements.push(state.revision);
    const delayed = await f.delayResponse(client, staleError);
    client.recordLocalOp(add('discarded', 'already sent'));
    const oldFlush = client.flushPatchOps();
    await delayed.ready;
    client.discardPendingWrites();
    assert.equal(client.isPatchFlushInFlight, true, 'discard must not release an outstanding request lock');
    // A remote lock change can discard one item while other items remain editable.
    client.access.capabilities.manageLocks = false;
    client.items = [{ id: 'locked', locked: true }];
    client.recordLocalOp({ type: 'item.update', id: 'locked', patch: { text: 'forbidden' } });
    client.recordLocalOp(add('fresh-item', 'allowed'));
    await client.flushPatchOps(); // The 220ms timer fires while the old request still owns the lock.
    assert.equal(f.requests.length, 1, 'fresh writes must not overlap the discarded request');
    assert.equal(client.pendingPatchOps.length, 1);
    delayed.release();
    await oldFlush;
    assert.equal(client.pendingPatchOps.length, 0, 'fresh queue must auto-drain without a further edit');
    assert.equal(client.pendingPatchBatch, null);
    assert.equal(client.hasPendingLocalSave, false);
    assert.equal(client.status, 'Saved');
    assert.equal(client.saveError, undefined, 'stale errors must not change current save status');
    assert.equal(f.requests.length, 2, 'the discarded batch must never be replayed');
    assert.notEqual(f.requests[1].opId, f.requests[0].opId);
    assert.equal(f.requests[1].baseRevision, f.requests[0].baseRevision, 'stale response must not update revision');
    assert.deepEqual(acknowledgements, [2], 'only the fresh response may acknowledge edit snapshots');
    assert.equal(client.lastSeenRevision, 2);
    assert.deepEqual(f.requests[1].ops, [add('fresh-item', 'allowed')]);
    assert.deepEqual((await f.disk()).items.map(item => item.text), ['already sent', 'allowed']);
  });
}

test('auto-drain keeps the fresh request locked while later edits queue', async t => {
  const f = await fixture(t);
  const client = await f.page();
  client.touch.cancel = () => {};
  client._abortEditModes = () => {};
  const oldResponse = await f.delayResponse(client);
  client.recordLocalOp(add('old-item', 'already sent'));
  const flushing = client.flushPatchOps();
  await oldResponse.ready;
  client.discardPendingWrites();
  client.recordLocalOp(add('fresh-item', 'fresh-item'));
  await client.flushPatchOps();
  const freshResponse = await f.delayResponse(client);
  oldResponse.release();
  // Race against the flush settling so a missing drain fails, rather than hangs.
  const started = await Promise.race([freshResponse.ready.then(() => true), flushing.then(() => false)]);
  assert.equal(started, true, client.saveError?.stack || 'old request completion must start the fresh request');
  assert.equal(client.isPatchFlushInFlight, true);
  assert.equal(client.pendingPatchBatch.ops[0].item.id, 'fresh-item');
  client.recordLocalOp(add('later-item', 'later'));
  await client.flushPatchOps();
  assert.equal(f.requests.length, 2, 'another timer cannot bypass the fresh request lock');
  freshResponse.release();
  await flushing;
  assert.equal(f.requests.length, 3);
  assert.equal(client.isPatchFlushInFlight, false);
  assert.equal(client.pendingPatchBatch, null);
  assert.equal(client.hasPendingLocalSave, false);
  assert.deepEqual((await f.disk()).items.map(item => item.text), ['already sent', 'fresh-item', 'later']);
});

test('discarded in-flight response cannot restart writes after edit access is removed', async t => {
  const f = await fixture(t);
  const client = await f.page();
  client.touch.cancel = () => {};
  client._abortEditModes = () => {};
  const delayed = await f.delayResponse(client);
  client.recordLocalOp(add('discarded', 'already sent'));
  const oldFlush = client.flushPatchOps();
  await delayed.ready;
  client.discardPendingWrites();
  client.recordLocalOp(add('fresh-item', 'queued before access loss'));
  await client.flushPatchOps();
  client.canEdit = false;
  client.access.capabilities.editItems = false;
  client.recordLocalOp(add('forbidden', 'not allowed'));
  delayed.release();
  await oldFlush;
  assert.equal(f.requests.length, 1);
  assert.equal(client.pendingPatchOps.length, 1, 'access guard must prevent even a previously queued write');
  assert.equal(client.pendingPatchBatch, null);
  assert.equal(client.isPatchFlushInFlight, false);
  assert.deepEqual((await f.disk()).items.map(item => item.text), ['already sent']);
});
