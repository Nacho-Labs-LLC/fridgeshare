const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// Deterministic handler proof, not a claim about native OS background delivery.
function fixture() {
  const listeners = {}, windowListeners = {}, timers = new Map(), captured = new Set();
  let timerId = 0;
  const element = () => ({ hidden: false, setAttribute() {}, addEventListener() {}, append() {},
    contains: () => false, replaceChildren() {}, style: {}, dataset: {}, classList: { toggle() {} } });
  const document = { hidden: false, body: element(), createElement: element,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); } };
  const window = { addEventListener(type, fn) { windowListeners[type] = fn; },
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); } };
  const source = fs.readFileSync(path.join(__dirname, '../src/fridge-canvas.js'), 'utf8');
  vm.runInNewContext(source.slice(0, source.indexOf('window.FridgeTouch = FridgeTouch;') + 'window.FridgeTouch = FridgeTouch;'.length), { window, document, Math });
  const item = { id: 'one', type: 'alphabet', x: 100, y: 100, width: 40, height: 40,
    rotation: 0, scale: 1, vx: 0, vy: 0, angularVelocity: 0,
    contains: () => true, editToggleContains: () => false };
  const writes = [];
  const canvas = { ...element(), setPointerCapture(id) { captured.add(id); },
    hasPointerCapture(id) { return captured.has(id); }, releasePointerCapture(id) { captured.delete(id); } };
  const fridge = { canvas, items: [item], camera: { x: 0, y: 0, scale: 1 }, canEditItem: () => true,
    getViewportPointer: e => ({ x: e.clientX, y: e.clientY }), viewportToWorld: p => p,
    // Keep the real pure geometry dependency; this fixture isolates lifecycle ownership.
    constrainItem(item) { Object.assign(item, require('../src/fridge-bounds').constrainItem(item, { minX: -1200, minY: -900, maxX: 1200, maxY: 900 })); },
    finishInteraction() {}, recordLocalOp(op) { writes.push(op); } };
  const touch = new window.FridgeTouch(fridge);
  // Layout is independently exercised in real Chromium; isolate gesture ownership here.
  touch.rebuildActions = () => {};
  function event(id, x = 100) { return { pointerId: id, pointerType: 'touch', clientX: x, clientY: 100,
    target: canvas, preventDefault() {}, stopImmediatePropagation() {} }; }
  function down(id, x) { const e = event(id, x); for (const fn of listeners.pointerdown) fn(e); touch.down(e); }
  function up(id) { const e = event(id); for (const fn of listeners.pointerup) fn(e); touch.up(e); }
  function boundary(kind) {
    if (kind === 'blur') windowListeners.blur();
    else { document.hidden = true; for (const fn of listeners.visibilitychange) fn(); document.hidden = false; }
  }
  return { touch, item, writes, timers, captured, down, up, event, boundary };
}
for (const kind of ['blur', 'hidden']) {
  test(`${kind}: missing old UP cannot poison repeated fresh DOWN/UP or hold`, () => {
    const f = fixture();
    f.down(1); f.touch.move(f.event(1, 130));
    assert.equal(f.item.x, 130);
    f.boundary(kind);
    assert.equal(f.item.x, 100); assert.equal(f.touch.contacts.size, 0);
    assert.equal(f.touch.allContacts.size, 0); assert.equal(f.captured.size, 0);
    assert.equal(f.timers.size, 0); assert.equal(f.touch.gesture, null);
    for (const id of [2, 3, 4]) {
      f.down(id); assert.equal(f.touch.gesture.id, id);
      // A retired finger's late events cannot steal the fresh session or commit.
      f.touch.move(f.event(1, 170)); f.up(1);
      assert.equal(f.touch.gesture.id, id);
      f.up(id); assert.equal(f.touch.selected, f.item);
      assert.equal(f.touch.contacts.size, 0);
    }
    f.down(5); for (const callback of f.timers.values()) callback();
    assert.equal(f.touch.gesture.mode, 'armed');
    f.up(5); assert.equal(f.writes.length, 0);
  });
  test(`${kind}: residual old contacts cannot commit a cancelled two-finger twist`, () => {
    const f = fixture(); f.down(1);
    for (const callback of f.timers.values()) callback();
    f.down(2, 140); f.touch.move(f.event(2, 160));
    f.item.rotation = 0.5; // Unsaved preview owned by the live rotation session.
    f.boundary(kind); assert.equal(f.item.rotation, 0);
    f.touch.move(f.event(2, 180)); f.up(2); f.up(1);
    assert.equal(f.touch.gesture, null); assert.equal(f.writes.length, 0);
    f.down(3); f.up(3); assert.equal(f.touch.selected, f.item);
  });
}
test('ordinary cancellation still drains residual contacts instead of treating them as fresh', () => {
  const f = fixture(); f.down(1); f.touch.cancel();
  assert.equal(f.touch.contacts.size, 1); f.down(2);
  assert.equal(f.touch.gesture, null); f.up(2); f.up(1);
  assert.equal(f.touch.contacts.size, 0); f.down(3); f.up(3);
  assert.equal(f.touch.selected, f.item); assert.equal(f.writes.length, 0);
});
