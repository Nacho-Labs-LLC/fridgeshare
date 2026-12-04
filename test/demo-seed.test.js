const assert = require('node:assert/strict');
const test = require('node:test');
const { createDemoSeed } = require('../apps/selfhost/demo-seed');
const { validateBoardState, ITEM_ID_PATTERN } = require('../core/board-state');
const { itemWithinBounds } = require('../src/fridge-bounds');

test('demo uses all real item types with editable toys and clearly locked source notes', () => {
  const { items } = createDemoSeed();
  assert.deepEqual([...new Set(items.map(item => item.type))].sort(), ['alphabet', 'dryEraseBoard', 'emoji', 'note', 'polaroid']);
  assert.equal(items[0].id, 'demo-welcome');
  assert.equal(items[0].locked, true);
  assert.equal(items[0].link, 'https://github.com/nacho-labs-llc/fridgeshare');
  const sources = items.filter(item => item.type === 'note' && item.locked);
  assert.equal(sources.length, 2);
  for (const item of sources) {
    assert.match(item.text, /locked/i);
    assert.equal(item.link, 'https://github.com/nacho-labs-llc/fridgeshare');
    assert.ok(item.text.length < 130);
  }
  assert.ok(items.some(item => item.type === 'note' && !item.locked && item.text.includes('Move me')));
  assert.match(items[0].text, /Public demo\nResets in 4h\./);
  assert.equal(items.length, 23);
  assert.equal(items.filter(item => !item.locked).length, 10);
  const photos = items.filter(item => item.type === 'polaroid');
  assert.deepEqual(photos.map(item => item.src).sort(), ['/api/demo-assets/cat.jpg', '/api/demo-assets/dog.jpg']);
  assert.ok(photos.every(item => !item.locked && item.caption));
});

test('one household connects meals and groceries, plans, movies and mixed photo frames', () => {
  const { items } = createDemoSeed();
  const list = items.find(item => item.type === 'note' && item.paperStyle === 'grocery-list');
  assert.ok(list && !list.locked, 'shopping list is a real editable note');
  assert.ok(list.text.split('\n').length >= 3);
  const reminder = items.find(item => item.id === 'demo-edit-me');
  assert.ok(!reminder.locked && /movie/i.test(reminder.text));
  assert.equal(new Set(items.filter(item => item.type === 'polaroid').map(item => item.frameStyle)).size, 2);
  assert.deepEqual([...new Set(items.filter(item => item.type === 'alphabet').map(item => item.magnetStyle))], ['classic']);
  assert.match(items.find(item => item.id === 'demo-meals').text, /pasta[\s\S]*tacos[\s\S]*soup/);
  assert.match(list.text, /Tortillas[\s\S]*Basil/);
  assert.match(items.find(item => item.id === 'demo-plans').text, /baking[\s\S]*Gran[\s\S]*picnic/);
});

test('whiteboard doodles are editable surface-relative strokes, not an image', () => {
  const board = createDemoSeed().items.find(item => item.type === 'dryEraseBoard');
  assert.ok(board);
  assert.equal(board.locked, false);
  assert.ok(board.strokes.length >= 12 && board.strokes.length <= 100);
  assert.ok(new Set(board.strokes.map(stroke => stroke.color)).size >= 3);
  for (const stroke of board.strokes) {
    assert.ok(stroke.points.length >= 2 && stroke.points.length <= 300);
    for (const point of stroke.points) {
      assert.ok(point.x >= 4 && point.x <= board.width - 32);
      assert.ok(point.y >= 4 && point.y <= board.height - 32);
    }
  }
});

test('seed validates without losing fields and resets to independent, stable objects', () => {
  const seed = createDemoSeed();
  const result = validateBoardState(seed);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.value, seed);
  assert.ok(seed.items.length <= 200);
  assert.equal(new Set(seed.items.map(item => item.id)).size, seed.items.length);
  assert.ok(seed.items.every(item => ITEM_ID_PATTERN.test(item.id)));
  const pristine = JSON.stringify(seed);
  seed.items.find(item => item.type === 'alphabet').palette.base = '#000000';
  seed.items.find(item => item.type === 'dryEraseBoard').strokes[0].points[0].x = 999;
  seed.items.pop();
  assert.equal(JSON.stringify(createDemoSeed()), pristine);
});

// Independent conservative rotated bounds. Accepted seed permits only these
// small edge accents, not arbitrary overlap or a wholesale non-overlap waiver.
function bounds(item) {
  const w = Math.abs(Math.cos(item.rotation)) * item.width + Math.abs(Math.sin(item.rotation)) * item.height;
  const h = Math.abs(Math.sin(item.rotation)) * item.width + Math.abs(Math.cos(item.rotation)) * item.height;
  return { left: item.x - w / 2, right: item.x + w / 2, top: item.y - h / 2, bottom: item.y + h / 2 };
}

test('accepted cluster has bounded edge overlaps, clear source actions and visitor space within finite bounds', () => {
  const seed = createDemoSeed();
  const items = seed.items;
  const boxes = items.map(bounds);
  assert.ok(items.every(item => itemWithinBounds(item, seed.bounds)));
  assert.equal(seed.bounds.maxX - seed.bounds.minX, 2400);
  assert.equal(seed.bounds.maxY - seed.bounds.minY, 1800);
  assert.ok(Math.max(...boxes.map(box => box.right)) - Math.min(...boxes.map(box => box.left)) <= 860);
  assert.ok(Math.max(...boxes.map(box => box.bottom)) - Math.min(...boxes.map(box => box.top)) <= 640);
  const overlaps = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = boxes[i]; const b = boxes[j];
      if (a.right > b.left && b.right > a.left && a.bottom > b.top && b.bottom > a.top) overlaps.push([items[i].id, items[j].id]);
    }
  }
  assert.deepEqual(overlaps, [
    ['demo-meals', 'demo-pizza'], ['demo-groceries', 'demo-carrot'],
    ['demo-plans', 'demo-pizza'], ['demo-whiteboard', 'demo-photo-cat'],
  ]);
  for (let i = 0; i < items.length; i++) {
    if (!items[i].link) continue;
    const action = { ...boxes[i], top: boxes[i].bottom + 7, bottom: boxes[i].bottom + 56 };
    for (let j = 0; j < items.length; j++) {
      if (i === j) continue;
      const b = boxes[j];
      assert.ok(action.right <= b.left || b.right <= action.left || action.bottom <= b.top || b.bottom <= action.top, `source action ${items[i].id} blocked by ${items[j].id}`);
    }
  }
  // The child's drawing ends above the cat photo; its overlap is frame-only.
  const board = items.find(item => item.type === 'dryEraseBoard');
  const cat = boxes[items.findIndex(item => item.id === 'demo-photo-cat')];
  const lowestInk = board.y - board.height / 2 + 14 + Math.max(...board.strokes.flatMap(stroke => stroke.points.map(point => point.y + stroke.size / 2)));
  assert.ok(lowestInk < cat.top);
  assert.ok(seed.bounds.maxX - Math.max(...boxes.map(box => box.right)) > 700);
  assert.ok(seed.bounds.maxY - Math.max(...boxes.map(box => box.bottom)) > 500);
});

test('demo heading is an ordered row of real, locked alphabet magnets', () => {
  const heading = createDemoSeed().items.filter(item => item.id.startsWith('demo-heading-'));
  assert.equal(heading.map(item => item.label).join(''), 'FRIDGESHARE');
  assert.ok(heading.every(item => item.type === 'alphabet' && item.locked));
  assert.ok(heading.every((item, index) => !index || item.x > heading[index - 1].x));
  assert.ok(new Set(heading.map(item => item.palette.base)).size >= 4);
});
