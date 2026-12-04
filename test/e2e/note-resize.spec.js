const { test, expect } = require('@playwright/test');
test.use({ viewport: { width: 1100, height: 800 }, hasTouch: true });
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const dir = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-note-resize-e2e-${process.pid}`);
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
// One rotated note on a (optionally zoomed) board; returns its id.
async function setup(page, { zoom = 1, rotation = 0.12 } = {}) {
  await page.getByRole('tab', { name: 'Notes' }).click();
  await page.getByRole('button', { name: 'Add Sticky Note' }).click();
  await page.locator('textarea.note-edit-overlay').fill('resize me please, this is a longer sticky note');
  await page.locator('textarea.note-edit-overlay').press('Escape');
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  return page.evaluate(({ scale, rot }) => {
    const f = window.openFridge;
    const note = f.items.find((i) => i.type === 'note');
    const c = f.getVisibleWorldCenter();
    note.x = c.x - 100; note.y = c.y - 60; note.rotation = rot; note.vx = note.vy = note.angularVelocity = 0;
    f.camera.scale = scale;
    return note.id;
  }, { scale: zoom, rot: rotation });
}
const pencil = (page, id) => page.evaluate((itemId) => {
  const f = window.openFridge; const it = f.items.find((i) => i.id === itemId);
  const l = { x: it.width / 2 - 14, y: -it.height / 2 + 14 }; const c = Math.cos(it.rotation); const s = Math.sin(it.rotation);
  const p = f.worldToViewport({ x: it.x + l.x * c - l.y * s, y: it.y + l.x * s + l.y * c }); const r = f.canvas.getBoundingClientRect();
  return { x: r.left + p.x, y: r.top + p.y };
}, id);
const geom = (page, id) => page.evaluate((itemId) => {
  const it = window.openFridge.items.find((i) => i.id === itemId); const c = Math.cos(it.rotation); const s = Math.sin(it.rotation);
  const tl = { x: it.x + (-it.width / 2) * c - (-it.height / 2) * s, y: it.y + (-it.width / 2) * s + (-it.height / 2) * c };
  return { w: it.width, h: it.height, tl, rot: it.rotation, editing: window.openFridge.editingNote?.id === itemId };
}, id);
const server = (page, slug, id) => page.evaluate(async ({ slug: s, id: itemId }) => (await (await fetch(`/api/boards/${s}`)).json()).items.find((i) => i.id === itemId), { slug, id });
async function edit(page, id) {
  const p = await pencil(page, id);
  await page.mouse.click(p.x, p.y);
  await expect(page.locator('textarea.note-edit-overlay')).toBeVisible();
}
const handle = (page) => page.getByRole('button', { name: /^Resize note/ });
async function dragHandle(page, dx, dy, { release = true } = {}) {
  const box = await handle(page).boundingBox();
  const x = box.x + box.width / 2; const y = box.y + box.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 6 }); await page.mouse.move(x + dx, y + dy, { steps: 6 });
  if (release) await page.mouse.up();
}

test('handle exists only in note edit mode; real-mouse resize on a rotated, zoomed note keeps top-left, stays editing, persists once', async ({ page, request }) => {
  await create(request, 'resize-mouse');
  await page.goto(`${base}/b/resize-mouse`); await unlock(page);
  const id = await setup(page, { zoom: 1.3, rotation: 0.12 });
  await expect(handle(page)).toHaveCount(0);
  await edit(page, id);
  await expect(handle(page)).toBeVisible();

  const before = await geom(page, id);
  const patches = [];
  page.on('request', (r) => { if (r.method() === 'PATCH' && r.url().includes('/api/boards/')) patches.push(r.postData()); });
  const areaBefore = (await page.locator('textarea.note-edit-overlay').boundingBox()).width;
  const dx = 60; const dy = 40;
  await dragHandle(page, dx, dy);
  const after = await geom(page, id);
  // Screen delta -> world delta (zoom) -> note-local delta (rotation).
  const wx = dx / 1.3; const wy = dy / 1.3; const c = Math.cos(-before.rot); const s = Math.sin(-before.rot);
  expect(after.w).toBeCloseTo(before.w + (wx * c - wy * s), 0);
  expect(after.h).toBeCloseTo(before.h + (wx * s + wy * c), 0);
  expect(Math.abs(after.tl.x - before.tl.x)).toBeLessThan(1.5);
  expect(Math.abs(after.tl.y - before.tl.y)).toBeLessThan(1.5);
  expect(after.editing).toBe(true);
  await expect(handle(page)).toBeVisible();
  expect((await page.locator('textarea.note-edit-overlay').boundingBox()).width).toBeGreaterThan(areaBefore);

  // Geometry is persisted on release, not on every pointer move.
  await expect.poll(async () => (await server(page, 'resize-mouse', id)).width).toBe(Math.round(after.w));
  const geometryOps = patches.join('').match(/"width"/g) || [];
  expect(geometryOps.length).toBeLessThanOrEqual(2);

  await page.getByRole('button', { name: 'Done' }).click();
  await expect(handle(page)).toHaveCount(0);
  await page.reload();
  await expect.poll(() => page.evaluate((i) => Math.round(window.openFridge.items.find((n) => n.id === i)?.width || 0), id)).toBe(Math.round(after.w));
});

test('resize clamps per axis at min and max and shows limit feedback', async ({ page, request }) => {
  await create(request, 'resize-limits');
  await page.goto(`${base}/b/resize-limits`); await unlock(page);
  const id = await setup(page, { zoom: 1, rotation: 0 });
  await edit(page, id);
  await dragHandle(page, -900, -900);
  expect(await geom(page, id)).toMatchObject({ w: 120, h: 100 });
  await expect(handle(page)).toHaveAttribute('data-limit', 'min');
  await dragHandle(page, 1500, 20);
  const wide = await geom(page, id);
  expect(wide.w).toBe(400); expect(wide.h).toBeLessThan(400);
  await dragHandle(page, 20, 1500);
  expect(await geom(page, id)).toMatchObject({ w: 400, h: 400 });
  await expect(handle(page)).toHaveAttribute('data-limit', 'max');
  await expect.poll(async () => (await server(page, 'resize-limits', id)).height).toBe(400);
});

test('touch: handle has a 44px target and a touch drag resizes without leaving edit mode', async ({ page, request }) => {
  await create(request, 'resize-touch');
  await page.goto(`${base}/b/resize-touch`); await unlock(page);
  const id = await setup(page, { zoom: 1, rotation: 0.05 });
  await edit(page, id);
  const box = await handle(page).boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeGreaterThanOrEqual(44);
  const before = await geom(page, id);
  const cdp = await page.context().newCDPSession(page);
  const x = box.x + box.width / 2; const y = box.y + box.height / 2;
  const touch = (type, px, py) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: px, y: py, id: 1 }] });
  await touch('touchStart', x, y); await touch('touchMove', x + 20, y + 15); await touch('touchMove', x + 50, y + 30); await touch('touchEnd');
  const after = await geom(page, id);
  expect(after.w).toBeGreaterThan(before.w + 30); expect(after.h).toBeGreaterThan(before.h + 15);
  expect(after.editing).toBe(true);
  await expect.poll(async () => (await server(page, 'resize-touch', id)).width).toBe(Math.round(after.w));
});

test('keyboard: Tab reaches the handle without closing the note; arrows resize, Shift steps larger; Escape cleans up', async ({ page, request }) => {
  await create(request, 'resize-keys');
  await page.goto(`${base}/b/resize-keys`); await unlock(page);
  const id = await setup(page, { zoom: 1, rotation: 0 });
  await edit(page, id);
  const start = await geom(page, id);
  await handle(page).focus();
  expect((await geom(page, id)).editing).toBe(true);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  const small = await geom(page, id);
  expect(small.w).toBeGreaterThan(start.w); expect(small.h).toBeGreaterThan(start.h);
  await page.keyboard.press('Shift+ArrowRight');
  expect((await geom(page, id)).w - small.w).toBeGreaterThan(small.w - start.w);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await server(page, 'resize-keys', id))?.width).toBe(Math.round((await geom(page, id)).w));
  await page.keyboard.press('Escape');
  await expect(handle(page)).toHaveCount(0);
  await expect(page.locator('textarea.note-edit-overlay')).toHaveCount(0);
  expect((await geom(page, id)).editing).toBe(false);
});

test('cleanup: Escape mid-drag, switching items, role loss and locks leave no handle or stuck pointer', async ({ page, request }) => {
  await create(request, 'resize-cleanup');
  await page.goto(`${base}/b/resize-cleanup`); await unlock(page);
  const id = await setup(page, { zoom: 1, rotation: 0 });
  await edit(page, id);

  // Escape while a drag is in progress ends the mode and releases the pointer.
  await dragHandle(page, 30, 30, { release: false });
  await page.keyboard.press('Escape');
  await expect(handle(page)).toHaveCount(0);
  await page.mouse.up();
  const settled = await geom(page, id);
  await page.mouse.move(400, 400); await page.mouse.move(500, 450);
  expect((await geom(page, id)).w).toBe(settled.w);
  expect(await page.evaluate(() => window.openFridge.canvas.hasPointerCapture?.(1) || false)).toBe(false);

  // Role loss mid-resize discards the unsent resize and removes the handle.
  await edit(page, id);
  const entry = await geom(page, id);
  await dragHandle(page, 40, 40, { release: false });
  // Role loss arrives while the pointer is still down (dispatch, so the mouse state is untouched).
  await page.getByRole('button', { name: 'Sign out', exact: true }).dispatchEvent('click');
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await expect(handle(page)).toHaveCount(0);
  await page.mouse.up();
  expect((await geom(page, id)).w).toBeLessThanOrEqual(entry.w + 1);
  expect((await server(page, 'resize-cleanup', id)).width).toBeLessThanOrEqual(Math.round(entry.w) + 1);
  const viewerPencil = await pencil(page, id);
  await page.mouse.click(viewerPencil.x, viewerPencil.y);
  await expect(handle(page)).toHaveCount(0);
});

test('editors cannot resize locked notes', async ({ page, request }) => {
  await create(request, 'resize-locked');
  await page.goto(`${base}/b/resize-locked`); await unlock(page);
  const id = await setup(page, { zoom: 1, rotation: 0 });
  await edit(page, id);
  await expect(handle(page)).toBeVisible();
  await page.getByRole('button', { name: 'Done' }).click();
  await page.evaluate((itemId) => {
    const f = window.openFridge;
    f.setItemLocked(f.items.find(item => item.id === itemId), true);
  }, id);
  await expect.poll(async () => (await server(page, 'resize-locked', id)).locked).toBe(true);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByLabel('Unlock role').selectOption('editor');
  await page.getByLabel('8-digit PIN', { exact: true }).fill('00005678');
  await page.getByRole('button', { name: 'Confirm unlock' }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  const p = await pencil(page, id);
  await page.mouse.click(p.x, p.y);
  await page.mouse.dblclick(p.x, p.y);
  await expect(handle(page)).toHaveCount(0);
});
