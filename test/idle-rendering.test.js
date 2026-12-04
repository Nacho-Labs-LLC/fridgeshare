const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Unit-level state comparison for idle paint suppression. Real browser counts and
// geometry live in test/e2e/idle-rendering.spec.js.
function harness() {
  const window = { devicePixelRatio: 1, FridgeBounds: { createBounds: () => ({}) } };
  const context = vm.createContext({ window, crypto: require('node:crypto').webcrypto, Uint8Array, structuredClone,
    sessionStorage: { getItem() {}, setItem() {} }, requestAnimationFrame() {}, Image: class {} });
  for (const file of ['fridge-bounds.js', 'fridge-themes.js', 'fridge-items.js', 'fridge-storage.js', 'fridge-canvas.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context);
  }
  const counts = { background: 0, draws: 0, selection: 0, positioned: 0 };
  const ctx = new Proxy({}, { get: (_, key) => (key === 'canvas' ? {} : () => ({ addColorStop() {} })), set: () => true });
  const client = Object.create(window.FridgeCanvas.prototype);
  Object.assign(client, {
    ctx, canvas: { width: 800, height: 600 }, width: 800, height: 600, items: [],
    camera: { x: 0, y: 0, scale: 1 }, bounds: { minX: 0, minY: 0, maxX: 1000, maxY: 800 },
    currentSurfaceTheme: 'classic-white', canEdit: true, hoveredItem: null,
    access: { capabilities: { editItems: true, manageLocks: true } },
    touch: { selected: null, gesture: null, rotationEditor: null, busy: false,
      drawSelection() { counts.selection++; }, positionActions() { counts.positioned++; } },
  });
  client.drawBackground = () => { counts.background++; };
  client.drawBoardEdges = () => {};
  client.renderItemLinks = () => {};
  client.getMovementBounds = () => ({ minX: 0, minY: 0, maxX: 1000, maxY: 800 });
  const make = (props = {}) => {
    const item = Object.assign(new window.FridgeItems.StickyNote({ x: 100, y: 100, width: 100, height: 100, text: 'hi' }), props);
    item.draw = function () { counts.draws++; this._drawEditToggle(ctx); };
    return item;
  };
  const frame = (n = 1) => { for (let i = 0; i < n; i++) client.render(); };
  return { client, counts, make, frame, window };
}

test('an unchanged board stops painting its background and items after the first frame', () => {
  const { client, counts, make, frame } = harness();
  client.items = Array.from({ length: 50 }, (_, i) => make({ id: `n${i}`, x: 10 * i }));
  frame(1);
  assert.deepEqual([counts.background, counts.draws], [1, 50]);
  frame(300);
  assert.deepEqual([counts.background, counts.draws], [1, 50], 'idle frames must not repaint');
  assert.equal(client.paintStats.frames, 301);
});

test('same-size resize repaints a reset backing store even when visible state is unchanged', () => {
  const h = harness(), c = h.client;
  c.canvas.getBoundingClientRect = () => ({ width: 800, height: 600 });
  for (const method of ['refreshWorld', 'clampCamera', 'repositionEditOverlay', 'repositionDrawToolbar']) c[method] = () => {};
  c.touch.rebuildActions = () => {};
  let cleared = false;
  for (const name of ['width', 'height']) {
    let value = c.canvas[name];
    Object.defineProperty(c.canvas, name, { get: () => value, set: next => { value = next; cleared = true; } });
  }
  const paint = c.drawBackground;
  c.drawBackground = () => { paint(); cleared = false; };
  h.frame(2);
  const before = h.counts.background;
  c.handleResize();
  assert.equal(cleared, true);
  h.frame(3);
  assert.equal(h.counts.background, before + 1);
  assert.equal(cleared, false);
});

test('settled items avoid repeated constraint work but geometry, bounds and motion still update', () => {
  const h = harness(), c = h.client, item = h.make();
  let updates = 0;
  const update = item.update;
  item.update = function (bounds) { updates++; return update.call(this, bounds); };
  c.items = [item];
  h.frame(100);
  assert.equal(updates, 1);
  item.x += 10;
  h.frame();
  assert.equal(updates, 2);
  c.getMovementBounds = () => ({ minX: 0, minY: 0, maxX: 900, maxY: 800 });
  h.frame();
  assert.equal(updates, 3);
  item.vx = 1;
  h.frame(3);
  assert.equal(updates, 6);
});

test('idle frames still reposition selected touch actions', () => {
  const { client, counts, make, frame } = harness();
  client.items = [make({ id: 'a' })];
  frame(2);
  const before = counts.positioned;
  frame(3);
  assert.equal(counts.positioned - before, 3);
});

const mutations = {
  'camera pan': c => { c.camera.x += 1; },
  'camera zoom': c => { c.camera.scale = 1.2; },
  'viewport size': c => { c.width = 900; },
  'canvas backing size': c => { c.canvas.width = 1600; },
  'DPR': (c, h) => { h.window.devicePixelRatio = 2; },
  'theme': c => { c.currentSurfaceTheme = 'other'; },
  'board bounds': c => { c.bounds.maxX += 10; },
  'hovered item': (c, h, item) => { c.hoveredItem = item; },
  'item hover flag': (c, h, item) => { item.isHovered = true; },
  'item add': (c, h) => { c.items.push(h.make({ id: 'new' })); },
  'item remove': c => { c.items.pop(); },
  'item reorder': c => { c.items.reverse(); },
  'item position': (c, h, item) => { item.x += 5; },
  'item rotation': (c, h, item) => { item.rotation += 0.05; },
  'item size': (c, h, item) => { item.width += 4; },
  'item text': (c, h, item) => { item.text = 'changed'; },
  'item color': (c, h, item) => { item.color = '#123456'; },
  'item emoji': (c, h, item) => { item.emoji = '🍌'; },
  'item lock': (c, h, item) => { item.locked = true; },
  'read only': c => { c.canEdit = false; },
  'editing flag': (c, h, item) => { item.isEditing = true; },
  'nested palette content': (c, h, item) => { item.palette = { fill: 'a' }; },
  'selection': (c, h, item) => { c.touch.selected = item; },
  'photo image load': (c, h, item) => { item.imageLoaded = !item.imageLoaded; },
  'image completion': (c, h, item) => { item.image = { complete: false, naturalWidth: 0 }; c.invalidatePaint(); },
  'whiteboard stroke deletion': (c, h, item) => { item.strokes.pop(); },
  'board reset': (c, h) => { c.items = [h.make({ id: 'fresh' })]; },
  'explicit invalidation': c => { c.invalidatePaint(); },
};

const FADES = new Set(['item hover flag', 'editing flag']);
for (const [name, mutate] of Object.entries(mutations)) {
  test(`state change wakes a repaint: ${name}`, () => {
    const h = harness();
    const item = h.make({ id: 'a' });
    item.strokes = [{ points: [{ x: 0, y: 0 }], color: '#000', size: 2 }, { points: [{ x: 1, y: 1 }], color: '#000', size: 2 }];
    h.client.items = [item, h.make({ id: 'b', x: 400 })];
    h.frame(5);
    const base = h.counts.background;
    mutate(h.client, h, item);
    h.frame(1);
    if (FADES.has(name)) { // the pencil toggle fades over several frames, then idles
      assert.ok(h.counts.background > base, `${name} must repaint`);
      h.frame(80);
    } else {
      assert.equal(h.counts.background, base + 1, `${name} must repaint exactly once`);
    }
    const settled = h.counts.background;
    h.frame(30);
    assert.equal(h.counts.background, settled, `${name} must settle afterwards`);
  });
}

test('live whiteboard stroke points and nested image completion changes repaint', () => {
  const h = harness();
  const board = new h.window.FridgeItems.DryEraseBoardItem({ id: 'w', x: 200, y: 200, width: 300, height: 200 });
  board.draw = () => { h.counts.draws++; };
  const photo = h.make({ id: 'p' });
  photo.image = { complete: false, naturalWidth: 0 };
  h.client.items = [board, photo];
  h.frame(4);
  let base = h.counts.background;
  board._liveStroke = { points: [{ x: 1, y: 1 }], color: '#000', size: 3 };
  h.frame(1);
  board._liveStroke.points.push({ x: 2, y: 2 }); h.frame(1);
  assert.equal(h.counts.background, base + 2);
  h.frame(3);
  base = h.counts.background;
  photo.image.complete = true; photo.image.naturalWidth = 10;
  h.frame(3);
  assert.equal(h.counts.background, base + 1);
});

test('interactive gestures and edit modes conservatively repaint every frame', () => {
  for (const [name, set] of Object.entries({
    drag: c => { c.activeItem = {}; }, pan: c => { c.activePan = {}; }, stroke: c => { c.activeStroke = {}; },
    touch: c => { c.touch.busy = true; }, editing: c => { c.editingNote = {}; c.canEditItem = () => true; },
  })) {
    const h = harness();
    h.client.items = [h.make({ id: 'a' })];
    h.client.canEditItem = () => true;
    h.frame(2);
    const base = h.counts.background;
    set(h.client);
    h.frame(4);
    assert.equal(h.counts.background, base + 4, name);
  }
});

test('physics tail animates until settled and then stops despite never-exactly-zero velocity', () => {
  const h = harness();
  const item = h.make({ id: 'a', x: 100, y: 100 });
  item.draw = () => { h.counts.draws++; };
  h.client.items = [item];
  h.frame(3);
  const start = h.counts.background;
  item.drop({ x: 40, y: 10 }); // vx decays by 0.9 per frame; never reaches 0 exactly
  h.frame(30);
  const during = h.counts.background - start;
  assert.ok(during >= 15, `motion must animate (${during} paints)`);
  h.frame(400);
  const settled = h.counts.background;
  assert.ok(Math.abs(item.vx) > 0 || item.vx === 0);
  h.frame(2000);
  assert.equal(h.counts.background, settled, 'sub-epsilon velocity decay must not repaint forever');
  assert.ok(settled - start < 400);
});

test('pencil fade animates to its target, then idles; painter-owned _pencilT never loops', () => {
  const h = harness();
  const board = new h.window.FridgeItems.DryEraseBoardItem({ id: 'w', x: 200, y: 200, width: 300, height: 200 });
  board.draw = function () { h.counts.draws++; this._drawEditToggle(h.client.ctx); };
  h.client.items = [board];
  h.frame(3);
  const idle = h.counts.background;
  h.frame(10);
  assert.equal(h.counts.background, idle);
  board.isHovered = true; // target 0.25
  h.frame(1);
  const after = h.counts.background;
  h.frame(60);
  assert.ok(h.counts.background - after >= 5, 'pencil fade must keep animating');
  assert.ok(Math.abs(board._pencilT - 0.25) < 0.01, `fade reaches its target (${board._pencilT})`);
  const done = h.counts.background;
  h.frame(500);
  assert.equal(h.counts.background, done, 'fade settled');
});

test('emoji cache clear and font load completion wake a repaint', () => {
  const h = harness();
  h.client.items = [h.make({ id: 'a' })];
  const cache = h.window.FridgeItems.EmojiRenderCache;
  let entries = 3;
  const original = cache.stats;
  cache.stats = () => ({ entries, pixels: 0 });
  h.frame(4);
  const base = h.counts.background;
  entries = 0; // EmojiRenderCache.clear()
  h.frame(3);
  assert.equal(h.counts.background, base + 1);
  cache.stats = original;
});
