const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const core = require('../core/board-state');
const { FileBoardStore } = require('../apps/selfhost/file-board-store');
const item = (extra = {}) => ({ id: 'finite-item', type: 'emoji', x: 0, y: 0, width: 100, height: 80, rotation: 0, emoji: '⭐', ...extra });

test('state validation rejects malformed bounds and placements beyond rotated inset', () => {
  assert.equal(core.validateBoardState({ items: [], bounds: { minX: 0 } }).ok, false);
  const bounds = { minX: -1200, minY: -900, maxX: 1200, maxY: 900 };
  const saved = core.normalizeSavedBoard({ items: [item()], bounds }, 'test-board');
  assert.deepEqual(core.publicBoardState(saved).bounds, bounds);
  for (const op of [
    { type: 'item.add', item: item({ id: 'outside-item', x: 1190 }) },
    { type: 'item.update', id: 'finite-item', patch: { x: 1190, bounds: { minX: -9999 } } },
  ]) {
    const result = core.applyBoardOps(saved, { opId: 'bounds-test', ops: [op] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'OUT_OF_BOUNDS');
  }
  const moved = core.applyBoardOps(saved, { opId: 'valid-move', bounds: { minX: -9999 }, ops: [{ type: 'item.update', id: 'finite-item', patch: { x: 500 } }] });
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.value.bounds, bounds);
  assert.notEqual(moved.value.bounds, saved.bounds);
  assert.equal(core.validateBoardState({ bounds, items: [item({ y: 880 })] }).code, 'OUT_OF_BOUNDS');
});

test('legacy file migration persists once and deletion/restart never shrinks the board', async () => {
  const dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'finite-board-'));
  try {
    const file = path.join(dir, 'test-board.json');
    await fs.writeFile(file, JSON.stringify({ items: [item({ x: 8000 })], privateSentinel: 'preserved' }));
    const store = new FileBoardStore({ dataDir: dir });
    const first = await store.read('test-board');
    const disk = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(disk.bounds, first.value.bounds);
    assert.equal(disk.privateSentinel, 'preserved');
    await store.write('test-board', { items: [] });
    const restarted = await new FileBoardStore({ dataDir: dir }).read('test-board');
    assert.deepEqual(restarted.value.bounds, first.value.bounds);
    await store.write('new-board', { items: [] });
    assert.ok(JSON.parse(await fs.readFile(path.join(dir, 'new-board.json'), 'utf8')).bounds);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('legacy geometry derives stable finite bounds without moving rotated outliers', () => {
  const board = core.normalizeSavedBoard({ items: [item({ x: -99000, y: 100000, rotation: Math.PI / 4 })] }, 'test-board');
  assert.ok(board.bounds, 'legacy boards acquire bounds');
  const geometry = require('../src/fridge-bounds');
  assert.ok(geometry.itemWithinBounds(board.items[0], board.bounds));
  assert.equal(board.items[0].x, -99000);
  assert.equal(board.items[0].y, 100000);
  assert.ok(board.bounds.maxX - board.bounds.minX >= 2400);
  assert.ok(board.bounds.maxY - board.bounds.minY >= 1800);
  const candidate = item({ x: board.bounds.maxX, rotation: Math.PI / 4 });
  const original = { ...candidate };
  const clamped = geometry.constrainItem(candidate, board.bounds);
  assert.deepEqual(candidate, original);
  assert.ok(geometry.itemWithinBounds({ ...candidate, ...clamped }, board.bounds));
});
