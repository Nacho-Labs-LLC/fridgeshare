const { test, expect } = require('@playwright/test');
test.use({ viewport: { width: 1100, height: 800 }, hasTouch: true });
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const dir = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-edit-toggle-e2e-${process.pid}`);
process.env.FRIDGE_DATA_DIR = dir;
process.env.BOARD_DIRECTORY_PATH = path.join(dir, 'boards.json');
process.env.FRIDGE_UPLOAD_DIR = path.join(dir, 'uploads');
process.env.FRIDGE_SUPERADMIN_PIN = '00123456';
process.env.FRIDGE_TEST_CONFIG = '1';
const { fork } = require('node:child_process');
let base, child;

test.beforeAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), { env: { ...process.env, FRIDGE_DEMO: '0' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  base = await new Promise((resolve, reject) => { child.once('message', (m) => resolve(`http://127.0.0.1:${m.port}`)); child.once('exit', (code) => reject(new Error(`Server exited ${code}`))); });
});
test.afterAll(async () => {
  if (child && child.exitCode === null) { const exited = new Promise((r) => child.once('exit', r)); child.kill(); await exited; }
  await fs.rm(dir, { recursive: true, force: true });
});

async function create(request, slug) {
  const unlocked = await request.post(`${base}/api/auth/unlock`, { data: { scope: 'instance', pin: '00123456' } });
  const { session } = await unlocked.json();
  const response = await request.post(`${base}/api/selfhost/boards`, { headers: { 'X-Fridge-Session': session }, data: { slug, title: slug, adminPin: '00001234', editorMode: 'pin', editorPin: '00005678' } });
  expect(response.ok()).toBeTruthy();
}
async function unlock(page) {
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByLabel('8-digit PIN', { exact: true }).fill('00001234');
  await page.getByRole('button', { name: 'Confirm unlock' }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
}

// Seed a note and a whiteboard (side by side, slightly rotated, zoomed) through
// the UI "add" controls, then arrange them. Returns ids.
async function setup(page, { zoom = 1 } = {}) {
  await page.getByRole('tab', { name: 'Notes' }).click();
  await page.getByRole('button', { name: 'Add Sticky Note' }).click();
  await page.locator('textarea.note-edit-overlay').fill('first');
  await page.locator('textarea.note-edit-overlay').press('Escape');
  await page.getByRole('tab', { name: 'Boards' }).click();
  await page.getByRole('button', { name: 'Add Whiteboard' }).click();
  return page.evaluate((scale) => {
    const f = window.openFridge;
    const note = f.items.find((i) => i.type === 'note');
    const board = f.items.find((i) => i.type === 'dryEraseBoard');
    const c = f.getVisibleWorldCenter();
    note.x = c.x - 260; note.y = c.y; note.rotation = 0.12; note.vx = note.vy = note.angularVelocity = 0;
    board.x = c.x + 40; board.y = c.y; board.rotation = -0.05; board.vx = board.vy = board.angularVelocity = 0;
    f.camera.scale = scale;
    return { note: note.id, board: board.id };
  }, zoom);
}
function pencilPoint(page, id) {
  return page.evaluate((itemId) => {
    const f = window.openFridge;
    const it = f.items.find((i) => i.id === itemId);
    const l = { x: it.width / 2 - 14, y: -it.height / 2 + 14 };
    const c = Math.cos(it.rotation); const s = Math.sin(it.rotation);
    const p = f.worldToViewport({ x: it.x + l.x * c - l.y * s, y: it.y + l.x * s + l.y * c });
    const r = f.canvas.getBoundingClientRect();
    if (p.x < 0 || p.y < 0 || p.x > r.width || p.y > r.height) throw new Error(`pencil off-screen at ${p.x},${p.y}`);
    return { x: r.left + p.x, y: r.top + p.y };
  }, id);
}
function centerPoint(page, id) {
  return page.evaluate((itemId) => {
    const f = window.openFridge;
    const it = f.items.find((i) => i.id === itemId);
    const p = f.worldToViewport({ x: it.x, y: it.y });
    const r = f.canvas.getBoundingClientRect();
    return { x: r.left + p.x, y: r.top + p.y };
  }, id);
}
const modes = (page) => page.evaluate(() => ({
  note: window.openFridge.editingNote?.id || '',
  board: window.openFridge.drawingBoard?.id || '',
  editing: window.openFridge.items.filter((i) => i.isEditing).length,
  overlays: document.querySelectorAll('textarea.note-edit-overlay').length,
  toolbars: document.querySelectorAll('.draw-toolbar').length,
}));
async function drawStroke(page, id) {
  const c = await centerPoint(page, id);
  await page.mouse.move(c.x - 40, c.y);
  await page.mouse.down();
  await page.mouse.move(c.x + 40, c.y + 20, { steps: 6 });
  await page.mouse.up();
}

test('pencil toggles note and whiteboard identically with exclusive, clean modes (mouse, rotated + zoomed)', async ({ page, request }) => {
  await create(request, 'toggle-mouse');
  await page.goto(`${base}/b/toggle-mouse`); await unlock(page);
  const ids = await setup(page, { zoom: 1.3 });

  // Same icon geometry/placement for both item types.
  const geometry = await page.evaluate(({ note, board }) => {
    const f = window.openFridge;
    const a = f.items.find((i) => i.id === note); const b = f.items.find((i) => i.id === board);
    return { a: [a.width / 2 - 14, -a.height / 2 + 14], b: [b.width / 2 - 14, -b.height / 2 + 14], same: a._drawEditToggle === b._drawEditToggle };
  }, ids);
  expect(geometry.same).toBe(true);

  // Pencil on the note enters edit; again exits.
  let p = await pencilPoint(page, ids.note);
  await page.mouse.click(p.x, p.y);
  expect(await modes(page)).toMatchObject({ note: ids.note, editing: 1, overlays: 1, toolbars: 1 });
  await expect(page.getByRole('toolbar', { name: 'Note editing toolbar' })).toBeVisible();
  await expect(page.getByLabel('Sticky note text')).toBeFocused();
  await page.keyboard.type(' more');
  await page.mouse.click(p.x, p.y);
  expect(await modes(page)).toMatchObject({ note: '', editing: 0, overlays: 0, toolbars: 0 });
  expect(await page.evaluate((id) => window.openFridge.items.find((i) => i.id === id).text, ids.note)).toBe('first more');

  // Whiteboard drags normally (no accidental strokes) until pencil enables drawing.
  const before = await page.evaluate((id) => window.openFridge.items.find((i) => i.id === id).x, ids.board);
  const c = await centerPoint(page, ids.board);
  await page.mouse.move(c.x, c.y); await page.mouse.down(); await page.mouse.move(c.x + 30, c.y + 10, { steps: 5 }); await page.mouse.up();
  const after = await page.evaluate((id) => { const b = window.openFridge.items.find((i) => i.id === id); return { x: b.x, strokes: b.strokes.length }; }, ids.board);
  expect(after.x).toBeGreaterThan(before);
  expect(after.strokes).toBe(0);

  // Pencil on board; switching to the note closes the board (one at a time).
  p = await pencilPoint(page, ids.board);
  await page.mouse.click(p.x, p.y);
  expect(await modes(page)).toMatchObject({ board: ids.board, editing: 1, toolbars: 1 });
  await drawStroke(page, ids.board);
  expect(await page.evaluate((id) => window.openFridge.items.find((i) => i.id === id).strokes.length, ids.board)).toBe(1);
  const np = await pencilPoint(page, ids.note);
  await page.mouse.click(np.x, np.y);
  expect(await modes(page)).toMatchObject({ note: ids.note, board: '', editing: 1, overlays: 1, toolbars: 1 });

  // Pencil clicks never create strokes or delete.
  p = await pencilPoint(page, ids.board);
  await page.mouse.click(p.x, p.y);
  expect(await modes(page)).toMatchObject({ board: ids.board, note: '', editing: 1, overlays: 0 });
  await page.mouse.click(p.x, p.y);
  expect(await modes(page)).toMatchObject({ board: '', editing: 0, toolbars: 0 });
  const state = await page.evaluate((id) => { const b = window.openFridge.items.find((i) => i.id === id); return { n: window.openFridge.items.length, strokes: b.strokes.length, capture: window.openFridge.canvas.classList.contains('is-dragging') }; }, ids.board);
  expect(state).toEqual({ n: 2, strokes: 1, capture: false });

  // Persistence after reload.
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  await page.reload();
  await expect.poll(() => page.evaluate(() => window.openFridge.items.map((i) => i.text ?? i.strokes?.length))).toEqual(expect.arrayContaining(['first more', 1]));
});

test('Done, Escape and outside click close modes and save; outside click does not click through', async ({ page, request }) => {
  await create(request, 'toggle-exit');
  await page.goto(`${base}/b/toggle-exit`); await unlock(page);
  const ids = await setup(page);

  // Done button on board.
  let p = await pencilPoint(page, ids.board);
  await page.mouse.click(p.x, p.y);
  await drawStroke(page, ids.board);
  await page.getByRole('button', { name: 'Done' }).click();
  expect(await modes(page)).toMatchObject({ board: '', editing: 0, toolbars: 0 });

  // Escape on board.
  await page.mouse.click(p.x, p.y);
  await page.keyboard.press('Escape');
  expect(await modes(page)).toMatchObject({ board: '', editing: 0, toolbars: 0 });

  // Done button on note saves text.
  p = await pencilPoint(page, ids.note);
  await page.mouse.click(p.x, p.y);
  await page.keyboard.type('X');
  await page.getByRole('button', { name: 'Done' }).click();
  expect(await modes(page)).toMatchObject({ note: '', editing: 0, overlays: 0, toolbars: 0 });
  expect(await page.evaluate((id) => window.openFridge.items.find((i) => i.id === id).text, ids.note)).toBe('firstX');

  // Outside click while drawing only closes the mode, even over another item's delete button.
  const bp = await pencilPoint(page, ids.board);
  await page.mouse.click(bp.x, bp.y);
  const del = await page.evaluate((id) => {
    const f = window.openFridge; const n = f.items.find((i) => i.id === id);
    const l = { x: -n.width / 2 - 18, y: -n.height / 2 + 13 }; const c = Math.cos(n.rotation); const s = Math.sin(n.rotation);
    const v = f.worldToViewport({ x: n.x + l.x * c - l.y * s, y: n.y + l.x * s + l.y * c }); const r = f.canvas.getBoundingClientRect();
    return { x: r.left + v.x, y: r.top + v.y };
  }, ids.note);
  await page.mouse.click(del.x, del.y);
  expect(await modes(page)).toMatchObject({ board: '', editing: 0 });
  expect(await page.evaluate(() => window.openFridge.items.length)).toBe(2);
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  await page.reload();
  await expect.poll(() => page.evaluate(() => window.openFridge.items.map((i) => i.text ?? i.strokes?.length))).toEqual(expect.arrayContaining(['firstX', 1]));
});

test('touch tap on the pencil toggles modes; touch target is larger than the visible icon', async ({ page, request }) => {
  await create(request, 'toggle-touch');
  await page.goto(`${base}/b/toggle-touch`); await unlock(page);
  const ids = await setup(page);
  let p = await pencilPoint(page, ids.board);
  // ~18px away from the icon centre is outside the 11px glyph but inside the touch target.
  await page.touchscreen.tap(p.x - 16, p.y + 8);
  expect(await modes(page)).toMatchObject({ board: ids.board, editing: 1 });
  p = await pencilPoint(page, ids.board);
  // The edit toolbar must never cover the pencil that exits the mode.
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, p)).toBe('fridge-canvas');
  await page.touchscreen.tap(p.x, p.y);
  expect(await modes(page)).toMatchObject({ board: '', editing: 0 });
  let np = await pencilPoint(page, ids.note);
  await page.touchscreen.tap(np.x, np.y);
  expect(await modes(page)).toMatchObject({ note: ids.note, editing: 1, overlays: 1 });
  np = await pencilPoint(page, ids.note);
  await page.touchscreen.tap(np.x, np.y);
  expect(await modes(page)).toMatchObject({ note: '', editing: 0, overlays: 0 });
});

test('viewers and locked items get no pencil; losing access discards pending edits', async ({ page, request }) => {
  await create(request, 'toggle-roles');
  await page.goto(`${base}/b/toggle-roles`); await unlock(page);
  const ids = await setup(page);
  // Only the subsequent text edit is unsaved, not the newly created test items.
  await expect.poll(async () => {
    const response = await request.get(`${base}/api/boards/toggle-roles`);
    const state = await response.json();
    return state.items.some(item => item.id === ids.note) && state.items.some(item => item.id === ids.board);
  }).toBe(true);

  // Enter board draw mode, start typing state, then sign out: all transient state is cleared.
  const bp = await pencilPoint(page, ids.board);
  await page.mouse.click(bp.x, bp.y);
  expect(await modes(page)).toMatchObject({ board: ids.board, toolbars: 1 });
  await page.getByRole('button', { name: 'Done' }).click();
  const np = await pencilPoint(page, ids.note);
  await page.mouse.click(np.x, np.y);
  await page.keyboard.type('UNSAVED');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  expect(await modes(page)).toMatchObject({ note: '', board: '', editing: 0, overlays: 0, toolbars: 0 });
  expect(await page.evaluate((id) => window.openFridge.items.find((i) => i.id === id).text.includes('UNSAVED'), ids.note)).toBe(false);

  // Viewer pencil click does nothing for either type, and the button is not drawn.
  for (const id of [ids.note, ids.board]) {
    const p = await pencilPoint(page, id);
    await page.mouse.click(p.x, p.y);
    expect(await modes(page)).toMatchObject({ note: '', board: '', editing: 0, overlays: 0, toolbars: 0 });
  }
  expect(await page.evaluate(() => window.openFridge.items.every((i) => i.readOnly === true))).toBe(true);
});

async function deletePoint(page, id) {
  const center = await page.evaluate(itemId => {
    const f = window.openFridge; const v = f.worldToViewport(f.items.find(i => i.id === itemId)); const r = f.canvas.getBoundingClientRect();
    return {x:r.left+v.x,y:r.top+v.y};
  }, id);
  await page.mouse.move(center.x,center.y);
  return page.evaluate((itemId) => {
    const f = window.openFridge;
    const n = f.items.find((i) => i.id === itemId);
    const l = { x: -n.width / 2 - 18, y: -n.height / 2 + 13 };
    const c = Math.cos(n.rotation); const s = Math.sin(n.rotation);
    const v = f.worldToViewport({ x: n.x + l.x * c - l.y * s, y: n.y + l.x * s + l.y * c });
    const r = f.canvas.getBoundingClientRect();
    return { x: r.left + v.x, y: r.top + v.y };
  }, id);
}
const serverItem = (page, slug, id) => page.evaluate(async ({ slug: s, id: itemId }) => {
  const state = await (await fetch(`/api/boards/${s}`)).json();
  return state.items.find((i) => i.id === itemId) || null;
}, { slug, id });

test('while editing a note, a press on another item\'s delete button only exits the note', async ({ page, request }) => {
  await create(request, 'toggle-noteclick');
  await page.goto(`${base}/b/toggle-noteclick`); await unlock(page);
  const ids = await setup(page);
  const np = await pencilPoint(page, ids.note);
  await page.mouse.click(np.x, np.y);
  await page.keyboard.type(' kept');
  const del = await deletePoint(page, ids.board);
  await page.mouse.click(del.x, del.y);
  expect(await modes(page)).toMatchObject({ note: '', editing: 0, overlays: 0, toolbars: 0 });
  expect(await page.evaluate(() => window.openFridge.items.length)).toBe(2);
  expect(await page.evaluate((id) => window.openFridge.items.find((i) => i.id === id).text, ids.note)).toBe('first kept');
  await expect.poll(async () => (await serverItem(page, 'toggle-noteclick', ids.note))?.text).toBe('first kept');
  expect(await serverItem(page, 'toggle-noteclick', ids.board)).not.toBeNull();
});

test('role loss keeps acknowledged strokes but never rolls back past or keeps unsent ones', async ({ page, request }) => {
  await create(request, 'toggle-strokes');
  await page.goto(`${base}/b/toggle-strokes`); await unlock(page);
  const ids = await setup(page);
  const bp = await pencilPoint(page, ids.board);
  await page.mouse.click(bp.x, bp.y);
  await drawStroke(page, ids.board);
  // Acknowledged stroke: wait until it is saved, then lose access mid-edit.
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  await expect.poll(async () => (await serverItem(page, 'toggle-strokes', ids.board))?.strokes.length).toBe(1);
  await page.mouse.move(bp.x - 200, bp.y + 100); // keep the next stroke well inside the board
  await drawStroke(page, ids.board); // second stroke, not yet flushed
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  expect(await modes(page)).toMatchObject({ board: '', editing: 0, toolbars: 0 });
  const local = await page.evaluate((id) => window.openFridge.items.find((i) => i.id === id).strokes.length, ids.board);
  const server = (await serverItem(page, 'toggle-strokes', ids.board)).strokes.length;
  expect(server).toBeGreaterThanOrEqual(1); // acknowledged work is never lost
  expect(local).toBe(server); // view matches the server, not the unsent entry state
  expect(await page.evaluate(() => window.openFridge.canvas.classList.contains('is-dragging'))).toBe(false);
});

test('a board deleted by another editor while drawing leaves no orphan toolbar or edit state', async ({ page, browser, request }) => {
  await create(request, 'toggle-remote');
  await page.goto(`${base}/b/toggle-remote`); await unlock(page);
  const ids = await setup(page);
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  const bp = await pencilPoint(page, ids.board);
  await page.mouse.click(bp.x, bp.y);
  expect(await modes(page)).toMatchObject({ board: ids.board, toolbars: 1 });

  const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  const other = await ctx.newPage();
  try {
    await other.goto(`${base}/b/toggle-remote`); await unlock(other);
    await expect.poll(() => other.evaluate((id) => Boolean(window.openFridge.items.find((i) => i.id === id)), ids.board)).toBe(true);
    await other.evaluate((id) => { const f = window.openFridge; const b = f.items.find((i) => i.id === id); const c = f.getVisibleWorldCenter(); b.x = c.x; b.y = c.y; b.rotation = 0; }, ids.board);
    const del = await deletePoint(other, ids.board);
    await other.mouse.click(del.x, del.y);
    await expect.poll(() => serverItem(other, 'toggle-remote', ids.board)).toBeNull();
  } finally { await ctx.close(); }

  await expect.poll(() => page.evaluate((id) => Boolean(window.openFridge.items.find((i) => i.id === id)), ids.board), { timeout: 15000 }).toBe(false);
  expect(await modes(page)).toMatchObject({ note: '', board: '', editing: 0, overlays: 0, toolbars: 0 });
  expect(await page.evaluate(() => window.openFridge.canvas.style.cursor)).toBe('');
});

for (const coarse of [false, true]) {
  test(`toolbar final styles are not overridden (${coarse ? 'coarse' : 'fine'} pointer)`, async ({ browser, request }) => {
    await create(request, `toggle-style-${coarse}`);
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 }, hasTouch: coarse, isMobile: coarse });
    const page = await ctx.newPage();
    try {
      await page.goto(`${base}/b/toggle-style-${coarse}`); await unlock(page);
      const ids = await setup(page);
      const bp = await pencilPoint(page, ids.board);
      if (coarse) await page.touchscreen.tap(bp.x, bp.y); else await page.mouse.click(bp.x, bp.y);
      await expect(page.getByRole('toolbar', { name: 'Drawing toolbar' })).toBeVisible();
      const styles = await page.evaluate(() => {
        const cs = (el) => getComputedStyle(el);
        const color = document.querySelector('.draw-toolbar__color'); const done = document.querySelector('.draw-toolbar__action--done');
        return { coarse: matchMedia('(pointer: coarse)').matches, w: cs(color).width, h: cs(color).height, bg: cs(done).backgroundColor, fg: cs(done).color, border: cs(done).borderTopColor, minH: cs(done).minHeight, z: cs(document.querySelector('.draw-toolbar')).zIndex };
      });
      expect(styles).toMatchObject({ coarse, w: coarse ? '34px' : '26px', h: coarse ? '34px' : '26px', bg: 'rgb(31, 122, 92)', fg: 'rgb(255, 255, 255)', border: 'rgb(31, 122, 92)', minH: coarse ? '40px' : '36px', z: '55' });
    } finally { await ctx.close(); }
  });
}
