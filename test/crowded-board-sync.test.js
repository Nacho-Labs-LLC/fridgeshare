const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { applyBoardOps, publicBoardState, publicBoardChanges } = require('../core/board-state');
const { FileBoardStore } = require('../apps/selfhost/file-board-store');

const add = id => ({ type: 'item.add', item: { id, type: 'note', x: 0, y: 0, width: 176, height: 176, text: id } });
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crowded-sync-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new FileBoardStore({ dataDir: root });
  await store.write('crowded-board', { revision: 0, theme: 'classic-white', items: [] });
  const requests = [];
  let lose = false;
  async function commit(payload, options) {
    const current = (await store.read('crowded-board')).value;
    const result = applyBoardOps(current, payload, options);
    if (!result.ok) throw Object.assign(new Error(result.error), { status: result.status || 400, body: { code: result.code } });
    await store.write('crowded-board', result.value);
    return publicBoardState(result.value);
  }
  const window = { setTimeout: () => 1, clearTimeout() {}, FridgeBounds: { createBounds: () => ({}) } };
  const context = vm.createContext({ window, crypto: webcrypto, Uint8Array, structuredClone,
    sessionStorage: { getItem() {}, setItem() {} }, requestAnimationFrame() {}, Image: class {} });
  for (const file of ['fridge-bounds.js', 'fridge-themes.js', 'fridge-items.js', 'fridge-storage.js', 'fridge-canvas.js']) {
    vm.runInContext(await fs.readFile(path.join(__dirname, '../src', file), 'utf8'), context);
  }
  window.FridgeTouch = class { inspectOps() {} inspectState() {} cancel() {} up() { return false; } };
  const proto = window.FridgeCanvas.prototype;
  for (const method of ['handleResize', 'addEvents', 'setupControls', 'loadOrSeed', 'updateBoardBounds',
    'playClack', 'constrainItem', 'enterNoteEditMode', '_abortEditModes', 'setSurfaceTheme',
    'refreshWorld', 'clampCamera', 'focusCameraOnItems']) proto[method] = () => {};
  proto.getVisibleWorldCenter = () => ({ x: 0, y: 0 });
  proto.showToast = function (text) { this.toast = text; };
  proto.updateModePill = function (text) { this.status = text; };
  const persistence = { kind: 'remote', async saveOps(payload) {
    requests.push(JSON.parse(JSON.stringify(payload)));
    const state = await commit(payload, { canManage: client.access.capabilities.manageLocks });
    if (lose) { lose = false; throw new Error('response lost after commit'); }
    return state;
  }, async loadChanges(since) {
    const value = (await store.read('crowded-board')).value;
    const history = value.changes || [];
    const needsSnapshot = since < value.revision && (!history.length || since < history[0].revision - 1);
    return { revision: value.revision, changes: publicBoardChanges(value, since), needsSnapshot,
      ...(needsSnapshot ? { state: publicBoardState(value) } : {}) };
  } };
  const client = new window.FridgeCanvas({ getContext: () => ({}), hasPointerCapture: () => false,
    classList: { remove() {} } }, { mode: 'remote', persistence,
    access: { capabilities: { editItems: true, manageBoard: true, manageLocks: true } } });
  client.lastSeenRevision = 0;
  persistence.load = async () => publicBoardState((await store.read('crowded-board')).value);
  return { client, requests, commit, store, lose() { lose = true; }, async disk() { return (await store.read('crowded-board')).value; } };
}

test('crowded queues drain immutable batches of at most 100 operations and retry an ambiguous commit exactly', async t => {
  const f = await fixture(t), c = f.client;
  c.recordLocalOp(add('seed-item'));
  await c.flushPatchOps();
  for (let i = 0; i < 205; i++) c.recordLocalOp({ type: 'item.update', id: 'seed-item', patch: { text: String(i) } });
  f.lose();
  await c.flushPatchOps();
  assert.equal(f.requests[1].ops.length, 100);
  assert.equal(c.status, 'Offline');
  c.pendingPatchOps[0].patch.text = 'changed while waiting';
  await c.flushPatchOps();
  assert.deepEqual(f.requests[2], f.requests[1]);
  assert.deepEqual(f.requests.map(r => r.ops.length), [1, 100, 100, 100, 5]);
  assert.equal((await f.disk()).items[0].text, '204');
  assert.equal(c.status, 'Saved');
});

for (const method of ['addAlphabetMagnet', 'addStickyNote', 'addEmojiSticker', 'addDryEraseBoard', 'addPolaroid']) {
  test(`${method} admits the 200th item but refuses the 201st with a full-board message`, async t => {
    const { client: c } = await fixture(t);
    c.items = Array.from({ length: 199 }, (_, i) => ({ id: `item-${i}` }));
    c[method](method === 'addPolaroid' ? '/uploads/test.png' : 'A', { x: 0, y: 0 });
    assert.equal(c.items.length, 200);
    c[method](method === 'addPolaroid' ? '/uploads/test.png' : 'A', { x: 0, y: 0 });
    assert.equal(c.items.length, 200, 'the protocol capacity must not be exceeded locally');
    assert.match(c.toast, /full.*200|200.*full/i);
    assert.equal(c.pendingPatchOps.length, 1);
  });
}

test('own ACK cannot skip another client revision, even during a held gesture and a second pending edit', async t => {
  const f = await fixture(t), c = f.client;
  c.recordLocalOp(add('local-one'));
  await f.commit({ baseRevision: 0, clientId: 'other-client', opId: 'other-change-0001', ops: [add('remote-one')] });
  c.activeItem = { id: 'held-item' };
  await c.flushPatchOps();
  c.recordLocalOp(add('local-two'));
  await c.pollRemoteState();
  assert.equal(c.items.some(i => i.id === 'remote-one'), false, 'held gesture defers changes');
  c.activeItem = null;
  await c.pollRemoteState();
  assert.equal(c.items.some(i => i.id === 'remote-one'), true, 'ACK must not skip the preceding remote revision');
  assert.equal(c.pendingPatchOps.length, 1);
  await c.flushPatchOps();
  assert.deepEqual((await f.disk()).items.map(i => i.id), ['remote-one', 'local-one', 'local-two']);
});

test('intervening remote text cannot reset physics advanced after an own geometry ACK', async t => {
  const f = await fixture(t), c = f.client;
  await f.commit({ opId: 'seed-physics-item', ops: [add('physics-item')] });
  await c.pollRemoteState();
  const item = c.items[0];
  await f.commit({ opId: 'remote-physics-text', ops: [{ type: 'item.update', id: item.id, patch: { text: 'remote text' } }] });
  item.x = 100;
  c.recordLocalOp({ type: 'item.update', id: item.id, patch: { x: 100 } });
  await c.flushPatchOps();
  item.x = 130; item.vx = 5;
  await c.pollRemoteState();
  assert.equal(c.items[0], item);
  assert.equal(item.text, 'remote text');
  assert.equal(item.x, 130);
  assert.equal(item.vx, 5);
});

test('a poll response captured before an ACK cannot roll back that acknowledged edit', async t => {
  const f = await fixture(t), c = f.client;
  await f.commit({ opId: 'seed-overlap-item', ops: [add('overlap-item')] });
  await c.pollRemoteState();
  await f.commit({ opId: 'other-overlap-edit', ops: [{ type: 'item.update', id: 'overlap-item', patch: { text: 'remote earlier' } }] });
  const load = c.persistence.loadChanges;
  let release, ready;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { ready = resolve; });
  c.persistence.loadChanges = async since => { const response = await load(since); ready(); await gate; return response; };
  const poll = c.pollRemoteState();
  await started;
  c.items[0].text = 'own acknowledged';
  c.recordLocalOp({ type: 'item.update', id: 'overlap-item', patch: { text: 'own acknowledged' } });
  await c.flushPatchOps();
  release(); await poll;
  assert.equal(c.items[0].text, 'own acknowledged');
  c.persistence.loadChanges = load;
  await c.pollRemoteState();
  assert.equal(c.items[0].text, 'own acknowledged');
});

for (const newerDraft of [false, true]) test(`polling a committed batch before its delayed ACK preserves later remote ordering (newer draft: ${newerDraft})`, async t => {
  const f = await fixture(t), c = f.client;
  await f.commit({ opId: 'seed-delayed-ack', ops: [add('delayed-item')] });
  await c.pollRemoteState();
  const save = c.persistence.saveOps;
  let release, committed;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { committed = resolve; });
  c.persistence.saveOps = async payload => { const result = await save(payload); committed(); await gate; return result; };
  c.items[0].text = 'A';
  c.recordLocalOp({ type: 'item.update', id: 'delayed-item', patch: { text: 'A' } });
  const flushing = c.flushPatchOps();
  await ready;
  await f.commit({ opId: 'remote-after-commit', ops: [{ type: 'item.update', id: 'delayed-item', patch: { text: 'B' } }] });
  if (newerDraft) {
    c.items[0].text = 'newer draft';
    c.recordLocalOp({ type: 'item.update', id: 'delayed-item', patch: { text: 'newer draft' } });
  }
  await c.pollRemoteState();
  const during = c.items[0].text;
  // A later feed page must not resurrect the already-observed immutable batch.
  await f.commit({ opId: 'another-remote-after-commit', ops: [{ type: 'item.update', id: 'delayed-item', patch: { text: 'B later' } }] });
  await c.pollRemoteState();
  const afterNextPoll = c.items[0].text;
  release(); await flushing;
  await c.pollRemoteState();
  assert.equal(during, newerDraft ? 'newer draft' : 'B');
  assert.equal(afterNextPoll, newerDraft ? 'newer draft' : 'B later');
  assert.equal(c.items[0].text, (await f.disk()).items[0].text);
  assert.equal(c.items[0].text, newerDraft ? 'newer draft' : 'B later');
  assert.equal(c.pendingPatchBatch, null);
  assert.equal(c.pendingPatchOps.length, 0);
  assert.equal(c.hasPendingLocalSave, false);
});

test('history fallback snapshot deferred by a gesture is applied even when its revision equals an own ACK', async t => {
  const f = await fixture(t), c = f.client;
  await f.commit({ opId: 'remote-pruned-operation', ops: [add('remote-pruned')] }, { maxHistoryBytes: 0 });
  c.recordLocalOp(add('local-after-pruned'));
  c.activeItem = { id: 'gesture-owner' };
  await c.flushPatchOps();
  await c.pollRemoteState();
  assert.equal(c.deferredRemoteState.revision, c.lastSeenRevision);
  c.activeItem = null;
  c.finishInteraction();
  assert.equal(c.items.some(i => i.id === 'remote-pruned'), true);
});

test('same-tab identity from an earlier page is not mistaken for an acknowledged operation', async t => {
  const f = await fixture(t), c = f.client;
  await f.commit({ baseRevision: 0, clientId: c.clientId, opId: 'previous-page-operation', ops: [add('previous-page')] });
  await c.pollRemoteState();
  assert.equal(c.items.some(i => i.id === 'previous-page'), true);
});

for (const kind of ['item.delete', 'item.setLocked']) {
  test(`remote ${kind} retires only affected queued edits and preserves unrelated later changes`, async t => {
    const f = await fixture(t), c = f.client;
    await f.commit({ opId: 'seed-remote-items', ops: [add('target-item'), add('other-item')] });
    await c.pollRemoteState();
    c.access.capabilities.manageLocks = false;
    c.items.find(i => i.id === 'other-item').text = 'new local draft';
    c.recordLocalOp({ type: 'item.update', id: 'target-item', patch: { text: 'retire me' } });
    c.recordLocalOp({ type: 'item.update', id: 'other-item', patch: { text: 'new local draft' } });
    await f.commit({ opId: `remote-${kind}`, ops: [{ type: kind, id: 'target-item', locked: true },
      { type: 'item.update', id: 'other-item', patch: { text: 'older remote text' } }] });
    await c.pollRemoteState();
    assert.equal(c.items.find(i => i.id === 'other-item').text, 'new local draft');
    assert.equal(c.pendingPatchOps.length, 1);
    assert.equal(c.pendingPatchOps[0].id, 'other-item');
    await c.flushPatchOps();
    assert.equal((await f.disk()).items.find(i => i.id === 'other-item').text, 'new local draft');
  });
}

test('a poll response from a discarded write epoch cannot mutate the new epoch', async t => {
  const f = await fixture(t), c = f.client;
  await f.commit({ opId: 'old-epoch-remote', ops: [add('old-epoch-item')] });
  const load = c.persistence.loadChanges;
  let release, ready;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { ready = resolve; });
  c.persistence.loadChanges = async since => { const result = await load(since); ready(); await gate; return result; };
  const poll = c.pollRemoteState();
  await started;
  c.discardPendingWrites();
  c.recordLocalOp(add('new-epoch-item'));
  release(); await poll;
  assert.equal(c.lastSeenRevision, 0);
  assert.equal(c.items.length, 0);
  assert.equal(c.pendingPatchOps.length, 1);
});

test('an item-specific lock rejection preserves valid neighbors without treating it as loss of access', async t => {
  const f = await fixture(t), c = f.client;
  await f.commit({ opId: 'seed-server-lock', ops: [add('locked-on-server'), add('valid-neighbor')] });
  await c.pollRemoteState();
  c.access.capabilities.manageLocks = false;
  c.recordLocalOp({ type: 'item.update', id: 'locked-on-server', patch: { text: 'rejected' } });
  c.recordLocalOp({ type: 'item.update', id: 'valid-neighbor', patch: { text: 'valid later edit' } });
  await f.commit({ opId: 'server-lock-race', ops: [{ type: 'item.setLocked', id: 'locked-on-server', locked: true }] });
  await c.flushPatchOps();
  assert.equal((await f.disk()).items.find(i => i.id === 'valid-neighbor').text, 'valid later edit');
  assert.equal(c.canEdit, true);
  assert.equal(c.pendingPatchBatch, null);
});

test('retiring the only unsent write clears pending flags instead of leaving permanent Saving', async t => {
  const f = await fixture(t), c = f.client;
  await f.commit({ opId: 'seed-retired-item', ops: [add('retired-item')] });
  await c.pollRemoteState();
  c.recordLocalOp({ type: 'item.update', id: 'retired-item', patch: { text: 'discard me' } });
  await f.commit({ opId: 'delete-retired-item', ops: [{ type: 'item.delete', id: 'retired-item' }] });
  await c.pollRemoteState();
  assert.equal(c.pendingPatchOps.length, 0);
  assert.equal(c.hasPendingLocalSave, false);
  assert.equal(c.hasUnsavedLocalChanges, false);
});

for (const type of ['item.delete', 'item.setLocked']) {
  test(`${type} interrupts a mouse owner without discarding another item's queued edit`, async t => {
    const f = await fixture(t), c = f.client;
    await f.commit({ opId: 'seed-mouse-owner', ops: [add('mouse-owner'), add('mouse-neighbor')] });
    await c.pollRemoteState();
    c.access.capabilities.manageLocks = false;
    c.activeItem = c.items[0];
    c.dragPointerId = 7;
    c.dragOriginal = { x: 0, y: 0 };
    c.activeItem.x = 50;
    c.recordLocalOp({ type: 'item.update', id: 'mouse-neighbor', patch: { text: 'keep this' } });
    await f.commit({ opId: `interrupt-${type}`, ops: [{ type, id: 'mouse-owner', locked: true }] });
    await c.pollRemoteState();
    assert.equal(c.activeItem, null);
    assert.equal(c.pendingPatchOps.length, 1);
    assert.equal(type === 'item.delete' ? c.items.some(i => i.id === 'mouse-owner') : c.items[0].locked,
      type !== 'item.delete');
    await c.flushPatchOps();
    assert.equal((await f.disk()).items.find(i => i.id === 'mouse-neighbor').text, 'keep this');
  });
}

test('an async photo completing after another addition fills the board keeps the full message', async t => {
  const { client: c } = await fixture(t);
  c.items = Array.from({ length: 199 }, (_, i) => ({ id: `item-${i}` }));
  c.getViewportPointer = () => ({ x: 0, y: 0 });
  let complete;
  c.createPhotoSource = () => new Promise(resolve => { complete = resolve; });
  const drop = c.handleDrop({ preventDefault() {}, dataTransfer: { files: [{ type: 'image/png', size: 12 }] } });
  c.addEmojiSticker('A');
  complete('/uploads/example.png');
  await drop;
  assert.equal(c.items.length, 200);
  assert.match(c.toast, /full.*200|200.*full/i);
});

test('oversized import is refused before touching the existing board', async t => {
  const { client: c } = await fixture(t);
  const previous = c.items;
  assert.throws(() => c.loadState({ items: Array.from({ length: 201 }, (_, i) => add(`item-${i}`).item) }), /200/);
  assert.equal(c.items, previous);
});

test('rejection recovery observes a changed demo generation instead of hiding resets behind its recovery read', async t => {
  const f = await fixture(t), c = f.client;
  c.demo = true;
  c.persistence.generation = 'old-generation';
  c.lastSeenRevision = 5;
  c.patchRecoveryNeeded = true;
  await f.store.write('crowded-board', { ...(await f.disk()), generation: 'new-generation' });
  c.handleAccessOrResetError = error => { c.resetCode = error.body?.code; return true; };
  await c.pollRemoteState();
  assert.equal(c.resetCode, 'DEMO_RESET');
});

test('discarding writes retires recovery metadata along with batches', async t => {
  const { client: c } = await fixture(t);
  c.patchRecoveryNeeded = true;
  c.patchBatchLimit = 1;
  c.rejectedPatchMessage = 'old rejection';
  c.unreadPatchAcks.push({ revision: 3, ops: [add('old-acknowledgement')] });
  c.discardPendingWrites();
  assert.equal(c.patchRecoveryNeeded, false);
  assert.equal(c.patchBatchLimit, 100);
  assert.equal(c.rejectedPatchMessage, null);
  assert.equal(c.unreadPatchAcks.length, 0);
});

test('definitive rejection recovery waits for a held draft and retries when polling becomes idle', async t => {
  const { client: c } = await fixture(t);
  c.addEmojiSticker('🙂');
  c.pendingPatchOps[0].item.type = 'unsupported';
  c.activeItem = c.items[0];
  await c.flushPatchOps();
  assert.equal(c.items.length, 1, 'a recovery read must not overwrite a held draft');
  c.activeItem = null;
  await c.pollRemoteState();
  assert.equal(c.items.length, 0, 'rejected optimistic item must not remain as an unsaved ghost');
});

for (const status of [400, 413]) {
  test(`definitive ${status} rejection isolates bad operations and drains unrelated edits without Offline`, async t => {
    const f = await fixture(t), c = f.client;
    const save = c.persistence.saveOps;
    c.persistence.saveOps = async payload => {
      if (status === 413) {
        const state = (await f.disk());
        const result = applyBoardOps(state, payload, { maxStateBytes: 1400 });
        if (!result.ok) {
          f.requests.push(JSON.parse(JSON.stringify(payload)));
          throw Object.assign(new Error(result.error), { status: result.status || 400 });
        }
      }
      return save(payload);
    };
    if (status === 400) {
      c.recordLocalOp({ type: 'item.add', item: { ...add('invalid-item').item, type: 'unsupported' } });
    } else {
      for (let i = 0; i < 12; i++) c.recordLocalOp(add(`budget-item-${i}`));
    }
    c.recordLocalOp({ type: 'board.setTheme', theme: 'classic-white' });
    await c.flushPatchOps();
    assert.notEqual(c.status, 'Offline');
    assert.equal(c.pendingPatchBatch, null, 'definitively rejected IDs must not poison retries');
    assert.equal(c.pendingPatchOps.length, 0);
    assert.equal((await f.disk()).changes.at(-1).ops.at(-1).type, 'board.setTheme');
    assert.match(c.toast, /not saved|rejected|full|too large/i);
    const count = f.requests.length;
    await c.flushPatchOps();
    assert.equal(f.requests.length, count);
  });
}
