const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../src/fridge-items.js"), "utf8");

function createEnv() {
  const context = {
    window: {},
    crypto: { getRandomValues: (arr) => arr },
    Image: class {
      constructor() {}
      set src(value) {}
      get width() { return 100; }
      get height() { return 100; }
    }
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return context.window.FridgeItems;
}

test("itemFromJSON handles null and non-objects", () => {
  const { itemFromJSON } = createEnv();
  assert.equal(itemFromJSON(null), null);
  assert.equal(itemFromJSON(undefined), null);
  assert.equal(itemFromJSON("string"), null);
  assert.equal(itemFromJSON(123), null);
  assert.equal(itemFromJSON(true), null);
});

test("itemFromJSON returns correct subclasses for each type", () => {
  const { itemFromJSON, AlphabetMagnet, EmojiSticker, StickyNote, PolaroidItem, DryEraseBoardItem } = createEnv();

  assert.ok(itemFromJSON({ type: "alphabet" }) instanceof AlphabetMagnet);
  assert.ok(itemFromJSON({ type: "emoji" }) instanceof EmojiSticker);
  assert.ok(itemFromJSON({ type: "note" }) instanceof StickyNote);
  assert.ok(itemFromJSON({ type: "polaroid", src: "test.jpg" }) instanceof PolaroidItem);
  assert.ok(itemFromJSON({ type: "dryEraseBoard" }) instanceof DryEraseBoardItem);
});

test("locked state survives every item round trip", () => {
  const {itemFromJSON} = createEnv();
  for (const type of ['alphabet','emoji','note','polaroid','dryEraseBoard']) {
    const item = itemFromJSON({id:'locked-one',type,x:100,y:100,width:100,height:100,locked:true,link:'https://github.com/nacho-labs-llc/fridgeshare'});
    assert.equal(item.locked,true);
    assert.equal(item.toJSON().locked,true);
    assert.equal(item.toJSON().link,'https://github.com/nacho-labs-llc/fridgeshare');
  }
});

test("itemFromJSON returns null for unknown types", () => {
  const { itemFromJSON } = createEnv();
  assert.equal(itemFromJSON({ type: "unknown" }), null);
  assert.equal(itemFromJSON({ type: "" }), null);
  assert.equal(itemFromJSON({ }), null);
});

test('delete controls are outside the left edge and neither painted nor clickable until hover', () => {
  const { itemFromJSON } = createEnv();
  for (const type of ['alphabet', 'emoji', 'note', 'polaroid', 'dryEraseBoard']) {
    const item = itemFromJSON({ type, x: 300, y: 300, width: 100, height: 100, rotation: 0.65 });
    const world = (x, y) => ({ x: item.x + x * Math.cos(item.rotation) - y * Math.sin(item.rotation), y: item.y + x * Math.sin(item.rotation) + y * Math.cos(item.rotation) });
    const external = world(-68, -37);
    assert.equal(item.deleteContains(external), false);
    item._drawDeleteBtn(new Proxy({}, {get() { throw new Error('Hidden delete must not draw'); }}));
    item.isHovered = true;
    assert.equal(item.deleteContains(external), true);
    assert.equal(item.deleteContains(world(-37, -37)), false);
    const arcs = [];
    const ctx = {save(){},restore(){},beginPath(){},fill(){},fillText(){},arc(...args){arcs.push(args);}};
    item._drawDeleteBtn(ctx);
    assert.ok(arcs.length);
    assert.ok(arcs[0][0] + arcs[0][2] < -item.width / 2);
    item.readOnly = true;
    assert.equal(item.deleteContains(external), false);
  }
});
