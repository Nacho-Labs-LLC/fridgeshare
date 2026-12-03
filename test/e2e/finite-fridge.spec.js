const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// Every test owns an ephemeral real server and data directory. Never a preview URL.
let child, base, dir;
test.use({ hasTouch: true, viewport: { width: 1200, height: 800 } });
async function start(demo = true) {
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), {
    env: { ...process.env, FRIDGE_DEMO: demo ? '1' : '0', FRIDGE_DEMO_DATA_DIR: path.join(dir, 'demo'),
      FRIDGE_DATA_DIR: path.join(dir, 'ordinary'), BOARD_DIRECTORY_PATH: path.join(dir, 'ordinary', 'boards.json'), FRIDGE_UPLOAD_DIR: path.join(dir, 'ordinary', 'uploads'),
      FRIDGE_SUPERADMIN_PIN: '00123456',
      FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_RESET_MS: '3600000' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  base = await new Promise((resolve, reject) => {
    child.once('message', m => resolve(`http://127.0.0.1:${m.port}`));
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Finite fixture exited ${code}: ${stderr}`)));
  });
}
async function stop() {
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill(); await exited;
  }
}
test.beforeEach(async () => { dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'fridge-finite-')); await start(); });
test.afterEach(async () => { await stop(); if (dir) await fs.rm(dir, { recursive: true, force: true }); });
const frames = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function open(page) {
  await page.goto(base);
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await page.waitForFunction(() => window.openFridge?.demoViewInitialized && window.openFridge.items.length && !window.openFridge.hasUnsavedLocalChanges);
  if (!await page.locator('#kit-tray').evaluate(e => e.classList.contains('is-collapsed'))) await page.getByRole('tab', { selected: true }).click();
  await frames(page);
}
const snapshot = page => page.evaluate(() => {
  const f = window.openFridge;
  return { bounds: f.getState().bounds, camera: { ...f.camera }, width: f.width, height: f.height,
    items: f.items.map(i => ({ id: i.id, x: i.x, y: i.y, width: i.width, height: i.height, rotation: i.rotation })) };
});
function covered(s) {
  const b = s.bounds, c = s.camera;
  expect(b, 'persisted physical board metadata').toBeTruthy();
  expect(c.scale).toBeGreaterThanOrEqual(Math.max(s.width / (b.maxX - b.minX), s.height / (b.maxY - b.minY)) - 1e-8);
  expect(c.x).toBeGreaterThanOrEqual(b.minX - 1e-6);
  expect(c.y).toBeGreaterThanOrEqual(b.minY - 1e-6);
  expect(c.x + s.width / c.scale).toBeLessThanOrEqual(b.maxX + 1e-6);
  expect(c.y + s.height / c.scale).toBeLessThanOrEqual(b.maxY + 1e-6);
}
async function contact(page) {
  return page.evaluate(() => {
    const f = window.openFridge, r = f.canvas.getBoundingClientRect();
    for (let y = 180; y < innerHeight - 120; y += 35) for (let x = 100; x < innerWidth - 100; x += 35) {
      if ([-80, 0, 80].every(dx => document.elementFromPoint(x + dx, y) === f.canvas && !f.getTopItemAt(f.viewportToWorld({ x: x + dx - r.left, y: y - r.top })))) return { x, y };
    }
    return null;
  });
}
async function wheel(page, dx, dy, zoom = false) {
  const p = await contact(page); expect(p, 'empty exposed canvas').not.toBeNull();
  await page.mouse.move(p.x, p.y);
  if (zoom) await page.keyboard.down('Control');
  try { await page.mouse.wheel(dx, dy); await frames(page); }
  finally { if (zoom) await page.keyboard.up('Control'); }
}
async function pinch(page, inward) {
  const p = await contact(page); expect(p).not.toBeNull();
  const cdp = await page.context().newCDPSession(page);
  const dispatch = async (type, distance) => {
    await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: distance === null ? [] : [
      { id: 1, x: p.x - distance, y: p.y }, { id: 2, x: p.x + distance, y: p.y }] });
    await frames(page); // Flush each native event, not merely the completed gesture.
    covered(await snapshot(page));
  };
  try {
    await dispatch('touchStart', inward ? 80 : 12);
    for (let i = 1; i <= 6; i++) await dispatch('touchMove', inward ? 80 - i * 11 : 12 + i * 11);
    await dispatch('touchEnd', null);
  } finally { await dispatch('touchCancel', null).catch(() => {}); await cdp.detach(); }
}

test('real wheel and native pinch stop at full-canvas cover; far pans stop at physical edges', async ({ page, request }) => {
  test.setTimeout(60000);
  await open(page);
  const before = await snapshot(page); covered(before);
  await wheel(page, 0, -900, true);
  expect((await snapshot(page)).camera.scale, 'wheel genuinely zooms').toBeGreaterThan(before.camera.scale);
  await wheel(page, 0, 100000, true);
  let s = await snapshot(page); covered(s);
  expect(s.camera.scale).toBeCloseTo(Math.max(s.width / (s.bounds.maxX - s.bounds.minX), s.height / (s.bounds.maxY - s.bounds.minY)), 6);
  await pinch(page, false);
  expect((await snapshot(page)).camera.scale).toBeGreaterThan(s.camera.scale);
  for (let i = 0; i < 3; i++) { await pinch(page, true); covered(await snapshot(page)); }
  s = await snapshot(page);
  expect(s.camera.scale).toBeCloseTo(Math.max(s.width / (s.bounds.maxX - s.bounds.minX), s.height / (s.bounds.maxY - s.bounds.minY)), 6);
  await wheel(page, 0, -500, true);
  for (const sign of [-1, 1]) {
    await wheel(page, sign * 100000, sign * 100000);
    s = await snapshot(page); covered(s);
    expect(s.camera.x).toBeCloseTo(sign < 0 ? s.bounds.minX : s.bounds.maxX - s.width / s.camera.scale, 5);
    expect(s.camera.y).toBeCloseTo(sign < 0 ? s.bounds.minY : s.bounds.maxY - s.height / s.camera.scale, 5);
    const settled = s.camera;
    await wheel(page, sign * 100000, sign * 100000);
    expect((await snapshot(page)).camera).toEqual(settled);
  }
  for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(viewport); await frames(page);
    s = await snapshot(page); covered(s);
    expect(s.bounds).toEqual(before.bounds); expect(s.items).toEqual(before.items);
  }
  const board = await (await request.get(`${base}/api/boards/demo-board`)).json();
  expect(board.bounds).toEqual(before.bounds);
});

test('independent viewport clients share exact bounds and deleting content does not shrink persisted board after restart', async ({ page, browser, request }) => {
  await open(page);
  const original = await snapshot(page);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const phone = await context.newPage(); await open(phone);
    expect((await snapshot(phone)).bounds).toEqual(original.bounds); covered(await snapshot(phone));
    // A genuine UI deletion, with real persistence, followed by process restart.
    const p = await page.evaluate(() => {
      const f = window.openFridge, i = f.items.find(i => i.type === 'emoji' && !i.locked), r = f.canvas.getBoundingClientRect(), p = f.worldToViewport(i);
      return { id: i.id, x: r.left + p.x, y: r.top + p.y };
    });
    await page.touchscreen.tap(p.x, p.y);
    await page.getByRole('button', { name: 'Delete item', exact: true }).click();
    await expect.poll(async () => (await (await request.get(`${base}/api/boards/demo-board`)).json()).items.some(i => i.id === p.id)).toBe(false);
    const saved = await (await request.get(`${base}/api/boards/demo-board`)).json();
    expect(saved.bounds).toEqual(original.bounds);
    await context.close(); await page.goto('about:blank'); await stop(); await start();
    const restarted = await (await request.get(`${base}/api/boards/demo-board`)).json();
    expect(restarted.bounds).toEqual(saved.bounds); expect(restarted.items).toEqual(saved.items);
    await open(page); expect((await snapshot(page)).bounds).toEqual(saved.bounds);
  } finally { await context.close(); }
});

for (const input of ['mouse', 'touch']) test(`${input}: rotated item is constrained while held, then survives release, API save and reload`, async ({ page, request }) => {
  test.setTimeout(45000);
  await open(page);
  // Minimum cover keeps the seed reachable while exposing the actual left edge.
  await wheel(page, 0, 100000, true);
  await wheel(page, -100000, -100000);
  const initial = await snapshot(page);
  const target = await page.evaluate(() => {
    const f = window.openFridge, r = f.canvas.getBoundingClientRect();
    const i = f.items.find(i => !i.locked && i.type === 'polaroid');
    const p = f.worldToViewport(i);
    return { id: i.id, from: { x: r.left + p.x, y: r.top + p.y }, to: { x: 25, y: 180 } };
  });
  // Do not move the camera away from the physical boundary before dragging.
  target.from = await page.evaluate(id => {
    const f = window.openFridge, p = f.worldToViewport(f.items.find(i => i.id === id)), r = f.canvas.getBoundingClientRect();
    return { x: r.left + p.x, y: r.top + p.y };
  }, target.id);
  expect(await page.evaluate(p => document.elementFromPoint(p.x, p.y)?.id, target.from)).toBe('fridge-canvas');
  const cdp = input === 'touch' ? await page.context().newCDPSession(page) : null;
  async function send(type, point) {
    if (cdp) await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [{ id: 1, ...point }] : [] });
    else if (type === 'touchStart') { await page.mouse.move(point.x, point.y); await page.mouse.down(); }
    else if (type === 'touchMove') await page.mouse.move(point.x, point.y);
    else await page.mouse.up();
    await frames(page);
  }
  try {
    await send('touchStart', target.from);
    for (let n = 1; n <= 12; n++) await send('touchMove', { x: target.from.x + (target.to.x - target.from.x) * n / 12, y: target.from.y + (target.to.y - target.from.y) * n / 12 });
    const held = await snapshot(page), item = held.items.find(i => i.id === target.id);
    const angle = item.rotation || 0, hx = (item.width * Math.abs(Math.cos(angle)) + item.height * Math.abs(Math.sin(angle))) / 2;
    const hy = (item.height * Math.abs(Math.cos(angle)) + item.width * Math.abs(Math.sin(angle))) / 2;
    expect(item.x - hx).toBeCloseTo(held.bounds.minX + 20, 5);
    expect(item.y - hy).toBeGreaterThanOrEqual(held.bounds.minY + 20 - 1e-6);
    expect(item.x, 'drag must actually move item').not.toBe(initial.items.find(i => i.id === target.id).x);
    await send('touchMove', target.to); await send('touchEnd', null);
    await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
    const saved = await (await request.get(`${base}/api/boards/demo-board`)).json();
    const persisted = saved.items.find(i => i.id === target.id);
    expect(persisted.x).toBeCloseTo(item.x, 0); expect(persisted.y).toBeCloseTo(item.y, 0);
    await page.reload(); await open(page);
    const reloaded = await snapshot(page), actual = reloaded.items.find(i => i.id === target.id);
    expect(actual.x).toBeCloseTo(item.x, 0); expect(actual.y).toBeCloseTo(item.y, 0);
    expect(reloaded.bounds).toEqual(initial.bounds);
  } finally { if (cdp) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {}); await cdp.detach(); } else await page.mouse.up(); }
});

test('all five themes have opaque full-canvas coverage and a world-anchored, CSS-constant inside perimeter', async ({ page }) => {
  await open(page);
  // Foreground objects are suppressed only for pixel attribution, never geometry.
  await page.evaluate(() => { const f = window.openFridge; for (const i of f.items) i.draw = () => {}; f.drawHandle = () => {}; f.touch.drawSelection = () => {}; f.invalidatePaint(); });
  const themes = ['classic-white', 'brushed-stainless', 'retro-mint', 'warm-cream', 'slightly-worn-white'];
  for (const theme of themes) {
    await page.evaluate(theme => { window.openFridge.currentSurfaceTheme = theme; }, theme);
    const widths = [];
    for (const zoom of [0, -350]) {
      if (zoom) await wheel(page, 0, zoom, true);
      await wheel(page, -100000, -100000);
      const pixels = async () => page.evaluate(async () => {
        const f = window.openFridge, edge = f.drawBoardEdges;
        const wait = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        await wait(); const a = f.ctx.getImageData(0, 0, f.canvas.width, f.canvas.height).data;
        let b;
        try { f.drawBoardEdges = () => {}; f.invalidatePaint(); await wait(); b = f.ctx.getImageData(0, 0, f.canvas.width, f.canvas.height).data; }
        finally { f.drawBoardEdges = edge; f.invalidatePaint(); await wait(); }
        const dpr = f.canvas.width / f.width, y = Math.floor(f.canvas.height / 2), changed = [];
        for (let x = 0; x < f.canvas.width; x++) { const k = (y * f.canvas.width + x) * 4; if ([0,1,2].some(c => Math.abs(a[k+c] - b[k+c]) > 2)) changed.push(x / dpr); }
        let transparent = 0; for (let i = 3; i < a.length; i += 4) if (a[i] !== 255) transparent++;
        return { changed, transparent };
      });
      const atEdge = await pixels(); expect(atEdge.transparent).toBe(0);
      expect(atEdge.changed.length, `${theme}: visible contrast against actual background`).toBeGreaterThan(0);
      expect(Math.max(...atEdge.changed), 'edge stays inside board and near physical boundary').toBeLessThan(40);
      widths.push(Math.max(...atEdge.changed));
      await wheel(page, 300, 300);
      expect((await pixels()).changed, 'no fixed screen frame away from boundary').toEqual([]);
    }
    expect(Math.abs(widths[0] - widths[1]), `${theme}: CSS thickness does not scale with zoom`).toBeLessThanOrEqual(2);
  }
});

test('finite camera navigation cannot move locked items as editor or viewer', async ({ page, request }) => {
  await stop(); await start(false);
  const auth = await request.post(`${base}/api/auth/unlock`, { data: { scope: 'instance', pin: '00123456' } });
  expect(auth.ok()).toBe(true);
  const { session } = await auth.json();
  const created = await request.post(`${base}/api/selfhost/boards`, {
    headers: { 'X-Fridge-Session': session },
    data: { slug: 'finite-roles', title: 'Finite roles', adminPin: '00001234', editorMode: 'pin', editorPin: '00005678' },
  });
  expect(created.ok()).toBe(true);
  await page.goto(`${base}/b/finite-roles`);
  async function unlock(role, pin) {
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
    await page.getByLabel('Unlock role').selectOption(role);
    await page.getByLabel('8-digit PIN', { exact: true }).fill(pin);
    await page.getByRole('button', { name: 'Confirm unlock' }).click();
    await expect(page.locator('#role-indicator')).toHaveText(role === 'admin' ? 'Admin' : 'Editor');
  }
  await unlock('admin', '00001234');
  await page.getByRole('tab', { name: 'Notes', exact: true }).click();
  await page.getByRole('button', { name: 'Add Sticky Note', exact: true }).click();
  await page.locator('textarea.note-edit-overlay').fill('Finite locked note');
  await page.locator('textarea.note-edit-overlay').press('Escape');
  await page.getByRole('button', { name: 'Board settings', exact: true }).click();
  await page.getByRole('button', { name: 'Lock item: Finite locked note', exact: true }).click();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  const read = async () => { const response = await request.get(`${base}/api/boards/finite-roles`); expect(response.ok()).toBe(true); return response.json(); };
  const saved = await read();
  expect(saved.items.find(i => i.text === 'Finite locked note').locked).toBe(true);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await unlock('editor', '00005678');
  if (!await page.locator('#kit-tray').evaluate(e => e.classList.contains('is-collapsed'))) await page.getByRole('tab', { selected: true }).click();
  async function attemptDrag() {
    const p = await page.evaluate(() => {
      const f = window.openFridge, i = f.items.find(i => i.text === 'Finite locked note'), r = f.canvas.getBoundingClientRect(), p = f.worldToViewport(i);
      return { x: p.x + r.left, y: p.y + r.top };
    });
    expect(await page.evaluate(p => document.elementFromPoint(p.x, p.y)?.id, p)).toBe('fridge-canvas');
    await page.mouse.move(p.x, p.y); await page.mouse.down();
    await page.mouse.move(p.x + 160, p.y + 100, { steps: 12 }); await frames(page);
    expect((await snapshot(page)).items).toEqual(saved.items.map(i => ({ id: i.id, x: i.x, y: i.y, width: i.width, height: i.height, rotation: i.rotation })));
    await page.mouse.up(); await frames(page); covered(await snapshot(page));
  }
  await attemptDrag();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await unlock('admin', '00001234');
  await page.getByRole('button', { name: 'Board settings', exact: true }).click();
  await page.getByRole('button', { name: 'Unlock item: Finite locked note', exact: true }).click();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  const viewerBaseline = await read();
  expect(viewerBaseline.items.find(i => i.text === 'Finite locked note').locked).toBe(false);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await attemptDrag();
  await wheel(page, 100000, 100000); covered(await snapshot(page));
  expect(await read()).toEqual(viewerBaseline);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) test(`finite cover preserves real pan access to each demo item at ${viewport.width}x${viewport.height}`, async ({ page, request }) => {
  await page.setViewportSize(viewport); await open(page);
  const initial = await snapshot(page);
  const board = await (await request.get(`${base}/api/boards/demo-board`)).json();
  for (const item of initial.items) {
    // Navigate using actual wheel input; do not move items or force a camera fit.
    const delta = await page.evaluate(id => {
      const f = window.openFridge, r = f.canvas.getBoundingClientRect(), p = f.worldToViewport(f.items.find(i => i.id === id));
      return { x: p.x + r.left - innerWidth / 2, y: p.y + r.top - innerHeight / 2 };
    }, item.id);
    // Wheel panning is valid over an item too; its pointer must hit the canvas.
    const contact = await page.evaluate(() => {
      for (let y = 150; y < innerHeight - 80; y += 25) for (let x = 40; x < innerWidth - 40; x += 25) if (document.elementFromPoint(x, y)?.id === 'fridge-canvas') return { x, y };
    });
    expect(contact).toBeTruthy(); await page.mouse.move(contact.x, contact.y);
    await page.mouse.wheel(delta.x, delta.y); await frames(page); covered(await snapshot(page));
    const p = await page.evaluate(id => {
      const f = window.openFridge, r = f.canvas.getBoundingClientRect(), p = f.worldToViewport(f.items.find(i => i.id === id));
      return { x: p.x + r.left, y: p.y + r.top };
    }, item.id);
    expect(await page.evaluate(p => document.elementFromPoint(p.x, p.y)?.id, p), item.id).toBe('fridge-canvas');
    await page.touchscreen.tap(p.x, p.y);
    await expect.poll(() => page.evaluate(() => window.openFridge.touch.selected?.id)).toBe(item.id);
    // Dismiss the previous item's real toolbar before navigating to a neighbor.
    const empty = await page.evaluate(() => {
      const f=window.openFridge,r=f.canvas.getBoundingClientRect();
      for(let y=150;y<innerHeight-80;y+=25) for(let x=30;x<innerWidth-30;x+=25) if(document.elementFromPoint(x,y)===f.canvas&&!f.getTopItemAt(f.viewportToWorld({x:x-r.left,y:y-r.top}))) return {x,y};
    });
    expect(empty).toBeTruthy(); await page.touchscreen.tap(empty.x,empty.y);
    await expect.poll(() => page.evaluate(() => window.openFridge.touch.selected)).toBeNull();
  }
  const after = await snapshot(page); expect(after.bounds).toEqual(initial.bounds); expect(after.items).toEqual(initial.items);
  expect(await (await request.get(`${base}/api/boards/demo-board`)).json()).toEqual(board);
});
