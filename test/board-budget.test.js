const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { applyBoardOps, normalizeSavedBoard, publicBoardChanges, publicBoardState, validateBoardState } = require('../core/board-state');
const { FileBoardStore } = require('../apps/selfhost/file-board-store');
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const note = { id: 'note-alpha', type: 'note', x: 0, y: 0, text: 'before' };
const board = () => normalizeSavedBoard({ revision: 0, items: [note] }, 'test-board');
const update = (saved, patch, options) => applyBoardOps(saved, { opId: `edit:${saved.revision}`, ops: [{ type: 'item.update', id: note.id, patch }] }, options);

test('update history contains only canonical applicable fields and replays exactly', () => {
  const saved = board();
  const result = update(saved, { text: 'x'.repeat(65536), color: 'bad'.repeat(20000), paperStyle: 'bad!'.repeat(20000), sizePreset: {}, x: '12', rotation: 'bad', width: 999, emoji: 'z'.repeat(65536), strokes: ['z'.repeat(65536)], caption: 'z'.repeat(65536), palette: { extra: 'z'.repeat(65536) } });
  assert.equal(result.ok, true);
  const patch = result.change.ops[0].patch;
  assert.deepEqual(patch, { text: 'x'.repeat(220), color: '#ffe98a', paperStyle: 'yellow-sticky', sizePreset: '', x: 12, rotation: 0, width: 400 });
  assert.ok(bytes(result.change) < 1500);
  const replay = applyBoardOps(saved, { opId: 'replay:1', ops: result.change.ops });
  assert.deepEqual(replay.value.items, result.value.items);
  assert.deepEqual(publicBoardChanges(result.value, 0)[0].ops, result.change.ops);
});

test('history is a byte-bounded contiguous suffix, including an unretainable latest change', () => {
  let saved = board();
  for (let i = 0; i < 10; i++) {
    const result = update(saved, { text: '🙂'.repeat(110) }, { maxHistoryBytes: 1100 });
    assert.equal(result.ok, true);
    saved = result.value;
    assert.ok(bytes(saved.changes) <= 1100, 'UTF-8 history bytes');
    assert.equal(saved.changes.at(-1).revision, saved.revision);
    saved.changes.forEach((change, index) => assert.equal(change.revision, saved.revision - saved.changes.length + index + 1));
  }
  assert.ok(saved.changes.length < 10);
  const result = update(saved, { text: 'x'.repeat(220) }, { maxHistoryBytes: 100 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.changes, []);
  assert.equal(result.change, null, 'do not bypass history budget in mutation response');
  assert.deepEqual(publicBoardChanges(result.value, 0), []);
  assert.ok(result.value.revision > 0, 'server can detect missing history and require snapshot');
});

test('state byte overflow rejects operations and snapshots atomically', () => {
  const saved = board();
  const before = JSON.stringify(saved);
  const result = update(saved, { text: '🙂'.repeat(110) }, { maxStateBytes: 600 });
  assert.equal(result.ok, false);
  assert.equal(result.status, 413);
  assert.equal(result.code, 'BOARD_TOO_LARGE');
  assert.equal(JSON.stringify(saved), before);
  const snapshot = validateBoardState({ items: [{ ...note, text: '🙂'.repeat(110) }] }, { maxStateBytes: 500 });
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.status, 413);
});

test('store enforces cumulative history and pretty JSON budgets across restart without changing snapshots', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-budget-'));
  const limits = { maxHistoryBytes: 1000, maxStateBytes: 2000, maxPersistedBytes: 1800 };
  try {
    let saved = board();
    for (let i = 0; i < 10; i++) saved = update(saved, { text: 'x'.repeat(220) }).value;
    const expected = publicBoardState(saved);
    const store = new FileBoardStore({ dataDir, ...limits });
    const result = await store.write('test-board', { ...saved, editToken: 'private-token', customMetadata: { preserved: true } });
    assert.equal(result.ok, true);
    assert.ok(bytes(result.value.changes) <= limits.maxHistoryBytes);
    const raw = await fs.readFile(path.join(dataDir, 'test-board.json'), 'utf8');
    assert.ok(Buffer.byteLength(raw) <= limits.maxPersistedBytes, 'pretty serialized disk budget');
    assert.ok(bytes(JSON.parse(raw).changes) <= limits.maxHistoryBytes);
    assert.deepEqual(publicBoardState(result.value), expected);
    assert.equal(JSON.parse(raw).editToken, 'private-token');
    assert.deepEqual(JSON.parse(raw).customMetadata, { preserved: true });
    const restarted = await new FileBoardStore({ dataDir, ...limits }).read('test-board');
    assert.equal(restarted.ok, true);
    assert.deepEqual(restarted.value, result.value);
    assert.equal(await fs.readFile(path.join(dataDir, 'test-board.json'), 'utf8'), raw);
  } finally { await fs.rm(dataDir, { recursive: true, force: true }); }
});

test('store rejects oversized writes atomically and oversized files before parsing or migration', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-budget-'));
  try {
    const limits = { maxStateBytes: 1000, maxPersistedBytes: 1600 };
    const store = new FileBoardStore({ dataDir, ...limits });
    const first = await store.write('test-board', board());
    assert.equal(first.ok, true);
    const file = path.join(dataDir, 'test-board.json');
    const before = await fs.readFile(file, 'utf8');
    for (const payload of [ { ...first.value, items: [{ ...note, text: 'x'.repeat(1100) }] }, { ...first.value, customMetadata: 'x'.repeat(2000) } ]) {
      const rejected = await store.write('test-board', payload);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.status, 413);
      assert.equal(rejected.code, 'BOARD_TOO_LARGE');
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.deepEqual((await store.read('test-board')).value, first.value);
    }
    await fs.writeFile(file, '!'.repeat(1601)); // Invalid JSON proves rejection precedes parsing.
    const read = await new FileBoardStore({ dataDir, ...limits }).read('test-board');
    assert.equal(read.status, 413);
    assert.equal(read.code, 'BOARD_TOO_LARGE');
    assert.equal((await fs.stat(file)).size, 1601);
  } finally { await fs.rm(dataDir, { recursive: true, force: true }); }
});

test('ignored-only updates do not record unreplayable empty operations', () => {
  const saved = board();
  const before = JSON.stringify(saved);
  const result = update(saved, { caption: 'x'.repeat(65536), strokes: ['x'.repeat(65536)] });
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(saved), before);
});

test('every item type records canonical strings, numbers, palettes, strokes and only relevant fields', () => {
  const patch = {
    x: '300', y: '300', width: 'bad', height: null, rotation: 'bad',
    label: 'long', magnetStyle: '!'.repeat(1000), palette: { base: '#123456', dark: 'invalid', extra: 'x'.repeat(1000) },
    sizePreset: 'invalid!', text: 't'.repeat(65536), color: 'invalid', paperStyle: 'invalid!',
    emoji: '😀'.repeat(1000), src: '/api/demo-assets/cat.jpg', caption: 'c'.repeat(1000), frameStyle: 'invalid!', framePaletteIndex: 999,
    strokes: [{ color: 'invalid', size: 999, extra: 'x'.repeat(1000), points: [{ x: 9000, y: 'bad', extra: 'x'.repeat(1000) }] }],
  };
  for (const type of ['note', 'alphabet', 'emoji', 'polaroid', 'dryEraseBoard']) {
    const validated = validateBoardState({ items: [{ ...note, type, x: 300, y: 300, src: '/api/demo-assets/cat.jpg' }] });
    assert.equal(validated.ok, true);
    const saved = normalizeSavedBoard(validated.value, 'test-board');
    const result = update(saved, patch);
    assert.equal(result.ok, true, type);
    const item = result.value.items[0];
    const expected = Object.fromEntries(Object.keys(patch).filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]));
    assert.deepEqual(result.change.ops[0].patch, expected, type);
    assert.ok(bytes(result.change) < 2000, type);
    assert.deepEqual(applyBoardOps(saved, { opId: 'replay', ops: result.change.ops }).value.items, result.value.items, type);
    assert.deepEqual(normalizeSavedBoard(result.value, 'test-board').changes, result.value.changes, type);
  }
});

test('legacy raw history is discarded through the invalid record without losing visible items or metadata', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-budget-'));
  try {
    const file = path.join(dataDir, 'test-board.json');
    const payload = { ...board(), revision: 3, privateMetadata: 'keep', changes: [
      { revision: 1, opId: 'old:1', ops: [{ type: 'board.setTheme', theme: 'classic-white' }] },
      { revision: 2, opId: 'old:2', ops: [{ type: 'item.update', id: note.id, patch: { text: 'x'.repeat(65536), caption: 'x'.repeat(65536) } }] },
      { revision: 3, opId: 'old:3', ops: [{ type: 'item.update', id: note.id, patch: { text: 'before' } }] },
    ] };
    await fs.writeFile(file, JSON.stringify(payload));
    const result = await new FileBoardStore({ dataDir }).read('test-board');
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.items, payload.items);
    assert.deepEqual(result.value.changes.map(change => change.revision), [3]);
    const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(persisted.privateMetadata, 'keep');
    assert.deepEqual(persisted.items, payload.items);
    assert.ok(bytes(persisted.changes) < 1000);
    assert.deepEqual((await new FileBoardStore({ dataDir }).read('test-board')).value, result.value);
  } finally { await fs.rm(dataDir, { recursive: true, force: true }); }
});

test('legacy over-budget visible state is rejected unchanged rather than silently normalized away', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-budget-'));
  try {
    const file = path.join(dataDir, 'test-board.json');
    const raw = JSON.stringify({ items: [{ ...note, text: 'x'.repeat(2000) }], privateMetadata: 'keep' });
    await fs.writeFile(file, raw);
    const store = new FileBoardStore({ dataDir, maxStateBytes: 1000, maxPersistedBytes: 4000 });
    assert.equal((await store.read('test-board')).status, 413);
    const result = await store.write('test-board', { items: [] });
    assert.equal(result.status, 413);
    assert.equal(result.code, 'BOARD_TOO_LARGE');
    assert.equal(await fs.readFile(file, 'utf8'), raw);
    assert.equal(store.cache.size, 0);
  } finally { await fs.rm(dataDir, { recursive: true, force: true }); }
});

test('rejected replacement does not migrate or cache an uncached legacy board', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-budget-'));
  try {
    const file = path.join(dataDir, 'test-board.json');
    const raw = JSON.stringify({ items: [note], revision: 4, customMetadata: 'keep' });
    await fs.writeFile(file, raw);
    const store = new FileBoardStore({ dataDir, maxStateBytes: 1000 });
    const result = await store.write('test-board', { items: [{ ...note, text: 'x'.repeat(2000) }] });
    assert.equal(result.status, 413);
    assert.equal(await fs.readFile(file, 'utf8'), raw);
    assert.equal(store.cache.size, 0);
  } finally { await fs.rm(dataDir, { recursive: true, force: true }); }
});
