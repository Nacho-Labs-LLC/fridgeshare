const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function scene(demo = false) {
  const context = vm.createContext({
    window: {}, crypto: { getRandomValues: array => array },
    Image: class { set src(value) {} get width() { return 100; } get height() { return 100; } },
  });
  for (const file of ['fridge-bounds.js', 'fridge-themes.js', 'fridge-items.js', 'fridge-canvas.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context, { filename: file });
  }
  const f = Object.create(context.window.FridgeCanvas.prototype);
  Object.assign(f, {
    demo, demoViewInitialized: false, width: 800, height: 600,
    bounds: context.window.FridgeBounds.createBounds(),
    world: { width: 2400, height: 1800 }, camera: { x: -600, y: -500, scale: 1 }, items: [],
    touch: { cancel() {}, rebuildActions() {} }, _abortEditModes() {},
    setSurfaceTheme(theme) { this.currentSurfaceTheme = theme; },
    canEditItem(item) { return !item.locked; },
    getVisibleCanvasRect() { return { left: 16, top: 100, right: this.width - 16, bottom: this.height - 80 }; },
    compactProjectLinks() { return true; },
  });
  return { f, item: data => context.window.FridgeItems.itemFromJSON({ type: 'emoji', id: 'test-item', emoji: '⭐', width: 90, height: 80, x: 100, y: 100, rotation: 0, ...data }) };
}
const position = item => ({ x: item.x, y: item.y });
const state = () => ({ theme: 'classic-white', items: [
  { id: 'negative', type: 'emoji', emoji: '⭐', x: -650, y: -470, width: 90, height: 80, rotation: 0.4 },
  { id: 'far-corner', type: 'note', text: 'Beyond the old bottom-right', x: 3500, y: 2900, width: 180, height: 180, rotation: -0.2 },
  { id: 'locked', type: 'alphabet', char: 'A', x: -900, y: -800, width: 70, height: 80, locked: true },
] });
function assertCover(f) {
  const b = f.bounds, c = f.camera;
  assert.ok(c.scale >= Math.max(f.width / (b.maxX - b.minX), f.height / (b.maxY - b.minY)) - 1e-8);
  assert.ok(c.x >= b.minX - 1e-8 && c.y >= b.minY - 1e-8);
  assert.ok(c.x + f.width / c.scale <= b.maxX + 1e-8);
  assert.ok(c.y + f.height / c.scale <= b.maxY + 1e-8);
}
for (const demo of [false, true]) test(`${demo ? 'demo' : 'ordinary'} legacy migration encloses negative/outlying items without rebasing; persisted bounds survive physics and reload`, () => {
  const { f } = scene(demo), input = state();
  f.loadState(input);
  const expected = input.items.map(position), bounds = { ...f.bounds };
  assert.deepEqual(Array.from(f.items, position), expected);
  for (let frame = 0; frame < 60; frame++) for (const i of f.items) if (f.canEditItem(i)) i.update(f.getMovementBounds());
  assert.deepEqual(Array.from(f.items, position), expected);
  f.loadState({ ...input, bounds, items: f.items.map(i => i.toJSON()) });
  assert.deepEqual(Array.from(f.items, position), expected);
  assert.deepEqual({ ...f.bounds }, bounds); assertCover(f);
});
test('movement bounds are the stable physical board, never a viewport/content union', () => {
  const { f, item } = scene();
  f.items = [item({ x: -850, y: -750, rotation: Math.PI / 4 }), item({ id: 'far', x: 3400, y: 2800 })];
  const physical = { ...f.bounds };
  for (const camera of [{ x: -1200, y: -1000, scale: 0.25 }, { x: 3600, y: 3000, scale: 0.25 }]) {
    Object.assign(f.camera, camera);
    const before = JSON.stringify({ camera: f.camera, world: f.world, items: f.items.map(position) });
    const bounds = f.getMovementBounds();
    for (const key of ['minX', 'minY', 'maxX', 'maxY']) assert.equal(bounds[key], physical[key] + (key.startsWith('min') ? 20 : -20));
    assert.equal(JSON.stringify({ camera: f.camera, world: f.world, items: f.items.map(position) }), before);
  }
});
test('explicit bounds allow negative coordinates and retain rotated stationary items', () => {
  const { item } = scene(), object = item({ x: -800, y: -600, rotation: Math.PI / 3 });
  for (let frame = 0; frame < 60; frame++) object.update({ minX: -1000, minY: -1000, maxX: 3000, maxY: 2500 });
  assert.deepEqual(position(object), { x: -800, y: -600 }); assert.equal(object.rotation, Math.PI / 3);
});
test('legacy width/height physics retains its zero-origin boundary', () => {
  const { item } = scene(), object = item({ x: -500, y: -500 });
  object.update({ width: 1800, height: 1400 });
  assert.equal(object.x, object.width / 2); assert.equal(object.y, object.height / 2);
});
test('explicit physics retains finite persisted center limits', () => {
  const { item } = scene();
  for (const sign of [-1, 1]) {
    const object = item({ x: sign * 100010, y: sign * 100010 });
    object.update({ minX: -200000, minY: -200000, maxX: 200000, maxY: 200000 });
    assert.equal(object.x, sign * 100000); assert.equal(object.y, sign * 100000);
  }
});
test('camera stops at actual physical boundaries; repeated clamps and content deletion never grow/shrink the board', () => {
  const { f } = scene(); f.loadState(state()); const bounds = { ...f.bounds };
  for (const direction of [-1, 1]) {
    f.camera.x = direction * 1e7; f.camera.y = direction * 1e7; f.clampCamera();
    const settled = { ...f.camera };
    for (let i = 0; i < 100; i++) f.clampCamera();
    assert.deepEqual({ ...f.camera }, settled); assertCover(f);
    assert.equal(f.camera.x, direction < 0 ? bounds.minX : bounds.maxX - f.width / f.camera.scale);
    assert.equal(f.camera.y, direction < 0 ? bounds.minY : bounds.maxY - f.height / f.camera.scale);
  }
  f.items = []; f.clampCamera(); assert.deepEqual({ ...f.bounds }, bounds); assertCover(f);
});
test('empty-board camera and movement bounds stay finite at full-canvas minimum cover', () => {
  const { f } = scene(); f.camera.scale = 0.001; f.clampCamera(); assertCover(f);
  assert.ok(Object.values(f.camera).every(Number.isFinite)); assert.ok(Object.values(f.getMovementBounds()).every(Number.isFinite));
});
test('resize retains board and item geometry; camera may clamp but must cover the full canvas', () => {
  const { f } = scene(); f.loadState(state());
  const before = JSON.stringify({ bounds: f.bounds, items: f.items.map(position) });
  f.width = 8000; f.height = 3000; f.refreshWorld({ ...f.world }); f.clampCamera();
  assert.equal(JSON.stringify({ bounds: f.bounds, items: f.items.map(position) }), before); assertCover(f);
});
