const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');

// Only this suite's ephemeral loopback fixture is ever mutated. No preview URLs.
test.use({ viewport: { width: 1100, height: 800 }, hasTouch: true });
const dir = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-touch-acceptance-${process.pid}`);
let base, child, instanceSession;
test.beforeAll(async () => {
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), {
    env: { ...process.env, FRIDGE_DATA_DIR: dir, BOARD_DIRECTORY_PATH: path.join(dir, 'boards.json'),
      FRIDGE_UPLOAD_DIR: path.join(dir, 'uploads'), FRIDGE_SUPERADMIN_PIN: '00123456',
      FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_IDLE_MS: '300000', FRIDGE_DEMO: '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  base = await new Promise((resolve, reject) => {
    child.once('message', m => resolve(`http://127.0.0.1:${m.port}`));
    child.once('exit', code => reject(new Error(`Disposable fixture exited ${code}`)));
  });
});
test.afterAll(async () => {
  if (child && child.exitCode === null) { const exited = new Promise(r => child.once('exit', r)); child.kill(); await exited; }
  await fs.rm(dir, { recursive: true, force: true });
});
async function unlock(page) {
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByLabel('Unlock role').selectOption('admin');
  await page.getByLabel('8-digit PIN', { exact: true }).fill('00001234');
  await page.getByRole('button', { name: 'Confirm unlock' }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
}
async function closeTray(page) {
  const tray = page.locator('#kit-tray');
  if (!(await tray.getAttribute('class')).includes('is-collapsed')) await page.locator('#kit-tray [role="tab"][aria-selected="true"]').click();
  await expect(tray).toHaveClass(/is-collapsed/);
  // The tray changes the usable viewport; finish its layout transition first.
  await page.waitForTimeout(250);
}
async function board(request, page, type = 'alphabet', frameStyle = 'polaroid') {
  const slug = `touch-${randomUUID().slice(0, 12)}`;
  // Provision through one real instance session instead of repeatedly guessing
  // the same credential until the production-wide KDF budget is exhausted.
  if (!instanceSession) {
    const auth = await request.post(`${base}/api/auth/unlock`, { data: { scope: 'instance', pin: '00123456' } });
    expect(auth.status(), 'fixture instance unlock').toBe(200);
    instanceSession = (await auth.json()).session;
  }
  const session = instanceSession;
  const activity = await request.post(`${base}/api/auth/activity`, { headers: { 'X-Fridge-Session': session }, data: {} });
  expect(activity.status(), 'fixture instance session activity').toBe(200);
  const made = await request.post(`${base}/api/selfhost/boards`, { headers: { 'X-Fridge-Session': session },
    data: { slug, title: slug, adminPin: '00001234', editorMode: 'pin', editorPin: '00005678' } });
  expect(made.ok()).toBeTruthy();
  await page.goto(`${base}/b/${slug}`); await unlock(page);
  const tab = { alphabet: 'Letters', emoji: 'Emoji', note: 'Notes', dryEraseBoard: 'Boards', polaroid: 'Photos' }[type];
  const category = page.getByRole('tab', { name: tab, exact: true });
  // Clicking the already active category collapses it; do not hide our fixture.
  if (await category.getAttribute('aria-selected') !== 'true') await category.click();
  if (type === 'alphabet') await page.getByRole('button', { name: 'Add A magnet', exact: true }).click();
  if (type === 'emoji') await page.locator('.emoji-grid button').first().click();
  if (type === 'note') {
    await page.getByRole('button', { name: 'Add Sticky Note', exact: true }).click();
    await page.locator('textarea.note-edit-overlay').fill('Touch acceptance');
    await page.locator('textarea.note-edit-overlay').press('Escape');
  }
  if (type === 'dryEraseBoard') await page.getByRole('button', { name: 'Add Whiteboard', exact: true }).click();
  if (type === 'polaroid') await page.locator(`#photo-style-selector [data-style="${frameStyle}"]`).click();
  if (type === 'polaroid') await page.locator('#photo-file').setInputFiles({ name: 'touch.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64') });
  await expect.poll(() => page.evaluate(t => window.openFridge.items.find(i => i.type === t)?.id, type)).toBeTruthy();
  const id = await page.evaluate(t => window.openFridge.items.find(i => i.type === t).id, type);
  const read = async () => { const r = await request.get(`${base}/api/boards/${slug}`); expect(r.ok()).toBeTruthy(); return r.json(); };
  await expect.poll(async () => (await read()).items.some(i => i.id === id)).toBe(true);
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  const patch = async ops => {
    const r = await request.patch(`${base}/api/boards/${slug}`, { headers: { 'X-Fridge-Session': session }, data: { opId: randomUUID(), ops } });
    expect(r.ok()).toBeTruthy(); return r.json();
  };
  await closeTray(page);
  return { slug, id, read, patch };
}
async function reloadLoaded(page) {
  await page.reload();
  // Navigation can finish before the async board bootstrap or initial state load.
  await expect(page.locator('#mode-pill')).toHaveText(/^(Saved|View only) - /);
}
const camera = page => page.evaluate(() => ({ ...window.openFridge.camera }));
const geometry = (page, id) => page.evaluate(id => {
  const i = window.openFridge.items.find(i => i.id === id);
  return i && { x: i.x, y: i.y, width: i.width, height: i.height, rotation: i.rotation };
}, id);
const center = (page, id) => page.evaluate(id => {
  const f = window.openFridge, r = f.canvas.getBoundingClientRect(), p = f.worldToViewport(f.items.find(i => i.id === id));
  return { x: r.left + p.x, y: r.top + p.y };
}, id);
const world = (page, p) => page.evaluate(p => {
  const f = window.openFridge, r = f.canvas.getBoundingClientRect();
  return f.viewportToWorld({ x: p.x - r.left, y: p.y - r.top });
}, p);
const offset = (p, x, y = 0) => ({ x: p.x + x, y: p.y + y });
async function fingers(page) {
  const cdp = await page.context().newCDPSession(page), active = new Map();
  // CDP acknowledges injection before Chromium necessarily delivers pointer events.
  // Flush two frames so the next injection/read cannot race the event being tested.
  const flush = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return {
    async down(id, p) { active.set(id, { id, ...p }); await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [...active.values()] }); await flush(); },
    async move(points) { for (const [id, p] of points) active.set(id, { id, ...p }); await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [...active.values()] }); await flush(); },
    async up(id) {
      // Chromium wants the ENDING contact, not the survivor. [] ends all.
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: id === undefined ? [] : [active.get(id)] });
      if (id === undefined) active.clear(); else active.delete(id);
      await flush();
    },
    async cancel() { await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }); active.clear(); await flush(); },
    async close() { await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {}); await cdp.detach(); },
  };
}
function writes(page) {
  const seen = [];
  page.on('request', r => { if (['PATCH', 'PUT', 'DELETE'].includes(r.method()) && /\/api\/(boards|fridges)\//.test(r.url())) seen.push({ method: r.method(), body: r.postDataJSON() }); });
  return seen;
}
async function unchanged(b, before, seen) {
  // Longer than the save debounce: a transient optimistic write must not be hidden.
  await new Promise(r => setTimeout(r, 450));
  expect(await b.read()).toEqual(before); expect(seen).toEqual([]);
}
const actions = page => page.locator('#touch-item-actions');

for (const type of ['alphabet', 'emoji', 'note', 'dryEraseBoard', 'polaroid']) {
  test(`${type}: tap selects without geometry/order/revision writes; blank tap dismisses`, async ({ page, request }) => {
    const b = await board(request, page, type), before = await b.read(), initial = await geometry(page, b.id), seen = writes(page);
    const p = await center(page, b.id);
    await page.touchscreen.tap(p.x, p.y);
    expect(await geometry(page, b.id)).toEqual(initial);
    await expect(actions(page)).toBeVisible();
    await expect(actions(page).getByRole('button', { name: 'Delete item', exact: true })).toBeVisible();
    const specific = { note: 'Edit note', dryEraseBoard: 'Draw', polaroid: 'Edit caption', alphabet: 'Rotate item', emoji: 'Rotate item' }[type];
    await expect(actions(page).getByRole('button', { name: specific, exact: true })).toBeVisible();
    await page.touchscreen.tap(40, 300); await expect(actions(page)).toBeHidden();
    await unchanged(b, before, seen);
  });
  test(`${type}: a second contact before hold pinches board, never resizes/rotates/saves item`, async ({ page, request }) => {
    const b = await board(request, page, type), before = await b.read(), g = await geometry(page, b.id), cam = await camera(page), seen = writes(page), p = await center(page, b.id), t = await fingers(page);
    try {
      await t.down(1, p); await t.down(2, offset(p, 100));
      const anchor = await world(page, offset(p, 50));
      await t.move([[1, offset(p, -30, 20)], [2, offset(p, 170, 20)]]);
      const after = await camera(page); expect(after.scale).toBeCloseTo(cam.scale * 2, 2);
      const actual = await world(page, offset(p, 70, 20));
      expect(Math.abs(actual.x - anchor.x) * after.scale).toBeLessThanOrEqual(1);
      expect(Math.abs(actual.y - anchor.y) * after.scale).toBeLessThanOrEqual(1);
      await t.up(); expect(await geometry(page, b.id)).toEqual(g); await unchanged(b, before, seen);
    } finally { await t.close(); }
  });
}

for (const released of [1, 2]) {
  test(`pinch releasing finger ${released} rebases remaining pan with no jump or item grab`, async ({ page, request }) => {
    const b = await board(request, page), before = await b.read(), seen = writes(page), p = await center(page, b.id), t = await fingers(page);
    try {
      await t.down(1, p); await t.down(2, offset(p, 100));
      await t.move([[1, offset(p, -20)], [2, offset(p, 120)]]);
      const cam = await camera(page); await t.up(released); expect(await camera(page)).toEqual(cam);
      const survivor = released === 1 ? 2 : 1, start = offset(p, survivor === 1 ? -20 : 120);
      await t.move([[survivor, offset(start, 30, 15)]]);
      const next = await camera(page); expect(next.scale).toBe(cam.scale);
      expect(next.x).toBeCloseTo(cam.x - 30 / cam.scale, 2); expect(next.y).toBeCloseTo(cam.y - 15 / cam.scale, 2);
      await t.up(); await unchanged(b, before, seen);
    } finally { await t.close(); }
  });
}

test('provisional drag is rolled back when promoted to pinch; third contact cannot replace owners', async ({ page, request }) => {
  const b = await board(request, page), before = await b.read(), g = await geometry(page, b.id), seen = writes(page), p = await center(page, b.id), t = await fingers(page);
  try {
    await t.down(1, p); await t.move([[1, offset(p, 25)]]);
    expect((await geometry(page, b.id)).x).not.toBe(g.x);
    await t.down(2, offset(p, 125)); expect(await geometry(page, b.id)).toEqual(g);
    await t.down(3, { x: 60, y: 300 }); const cam = await camera(page);
    await t.move([[3, { x: 100, y: 380 }]]); expect(await camera(page)).toEqual(cam);
    await t.up(2); await t.move([[3, { x: 130, y: 400 }]]); expect(await camera(page)).toEqual(cam);
    await t.move([[1, offset(p, 45)]]); expect((await camera(page)).x).toBeCloseTo(cam.x - 20 / cam.scale, 2);
    await t.up(); await unchanged(b, before, seen);
  } finally { await t.close(); }
});

for (const variant of ['alphabet', 'emoji', 'polaroid', 'snapshot', 'sticker-cutout', 'tape-corners', 'magnetic-frame']) for (const released of [1, 2]) {
  const type = ['alphabet', 'emoji'].includes(variant) ? variant : 'polaroid';
  test(`${variant}: 400ms hold + incremental multi-turn twist; release ${released} commits once, drains survivor, persists/reloads`, async ({ page, request }) => {
    const b = await board(request, page, type, variant), p = await center(page, b.id), g = await geometry(page, b.id), cam = await camera(page), seen = writes(page), t = await fingers(page);
    const wrap = n => ((n + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    try {
      await t.down(1, p);
      await expect(actions(page)).not.toHaveAttribute('aria-label', /Rotation ready/);
      await page.waitForTimeout(460);
      await expect(actions(page)).toBeVisible();
      await expect(actions(page)).toHaveAttribute('aria-label', /Rotation ready/);
      await t.down(2, offset(p, 90));
      for (let n = 1; n <= 28; n++) {
        const angle = n * Math.PI / 6;
        await t.move([[2, offset(p, 90 * Math.cos(angle), 90 * Math.sin(angle))]]);
      }
      const expected = wrap(g.rotation + 28 * Math.PI / 6), preview = await geometry(page, b.id);
      expect(preview.rotation).toBeCloseTo(expected, 3);
      expect({ ...preview, rotation: g.rotation }).toEqual(g); expect(await camera(page)).toEqual(cam);
      expect(seen).toEqual([]);
      await t.up(released);
      await expect.poll(async () => (await b.read()).items.find(i => i.id === b.id)?.rotation).toBeCloseTo(expected, 3);
      const saved = await b.read();
      if (type === 'polaroid') expect(saved.items.find(i => i.id === b.id).frameStyle).toBe(variant);
      const remaining = released === 1 ? 2 : 1;
      await t.move([[remaining, offset(p, 160, 60)]]); await t.up();
      await page.waitForTimeout(450); expect(await b.read()).toEqual(saved);
      expect(seen).toHaveLength(1);
      await reloadLoaded(page); await expect.poll(() => geometry(page, b.id)).toMatchObject({ rotation: expect.any(Number) });
      expect((await geometry(page, b.id)).rotation).toBeCloseTo(expected, 3);
    } finally { await t.close(); }
  });
}

for (const mode of ['drag', 'twist']) {
  test(`touchcancel rolls back unsaved ${mode} and clears hold timers`, async ({ page, request }) => {
    const b = await board(request, page), g = await geometry(page, b.id), before = await b.read(), seen = writes(page), p = await center(page, b.id), t = await fingers(page);
    try {
      await t.down(1, p);
      if (mode === 'drag') await t.move([[1, offset(p, 50, 20)]]);
      else { await page.waitForTimeout(460); await t.down(2, offset(p, 100)); await t.move([[2, offset(p, 70, 70)]]); }
      expect(await geometry(page, b.id)).not.toEqual(g);
      await t.cancel(); await page.waitForTimeout(470); expect(await geometry(page, b.id)).toEqual(g);
      await unchanged(b, before, seen);
      await page.touchscreen.tap(40, 300); await page.touchscreen.tap(p.x, p.y);
      await expect(actions(page)).toBeVisible();
    } finally { await t.close(); }
  });
}

for (const role of ['locked', 'viewer']) {
  test(`${role}: one contact pans and two contacts zoom without item writes`, async ({ page, request }) => {
    const b = await board(request, page);
    if (role === 'locked') { await b.patch([{ type: 'item.setLocked', id: b.id, locked: true }]); await reloadLoaded(page); await unlock(page); }
    else await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await closeTray(page);
    const before = await b.read(), g = await geometry(page, b.id), cam = await camera(page), seen = writes(page), p = await center(page, b.id), t = await fingers(page);
    try {
      await t.down(1, p); await t.move([[1, offset(p, 30)]]);
      expect((await camera(page)).x).toBeCloseTo(cam.x - 30 / cam.scale, 2);
      await t.down(2, offset(p, 130)); await t.move([[1, offset(p, 10)], [2, offset(p, 150)]]); await t.up();
      expect((await camera(page)).scale).toBeGreaterThan(cam.scale); expect(await geometry(page, b.id)).toEqual(g);
      await unchanged(b, before, seen);
    } finally { await t.close(); }
  });
}

test('legacy canvas delete target never deletes on DOWN or a second finger', async ({ page, request }) => {
  const b = await board(request, page), before = await b.read(), seen = writes(page), p = await center(page, b.id), t = await fingers(page);
  const del = await page.evaluate(id => {
    const f = window.openFridge, i = f.items.find(i => i.id === id), x = -i.width / 2 - 18, y = -i.height / 2 + 13;
    const v = f.worldToViewport({ x: i.x + x * Math.cos(i.rotation) - y * Math.sin(i.rotation), y: i.y + x * Math.sin(i.rotation) + y * Math.cos(i.rotation) });
    const r = f.canvas.getBoundingClientRect(); return { x: r.left + v.x, y: r.top + v.y };
  }, b.id);
  try {
    await page.touchscreen.tap(p.x, p.y); await t.down(1, del);
    expect(await geometry(page, b.id)).toBeTruthy(); await t.cancel();
    await t.down(1, p); await t.down(2, del); expect(await geometry(page, b.id)).toBeTruthy();
    await t.up(); await unchanged(b, before, seen);
  } finally { await t.close(); }
});

for (const type of ['note', 'dryEraseBoard']) {
  test(`${type}: active edit/draw suppresses multitouch camera gestures; cancel discards live stroke`, async ({ page, request }) => {
    const b = await board(request, page, type), p = await center(page, b.id);
    await page.touchscreen.tap(p.x, p.y);
    await actions(page).getByRole('button', { name: type === 'note' ? 'Edit note' : 'Draw', exact: true }).click();
    const cam = await camera(page), g = await geometry(page, b.id), before = await b.read(), t = await fingers(page);
    try {
      const start = offset(p, -30, 15);
      await t.down(1, start); await t.move([[1, offset(start, 20, 10)]]);
      await t.down(2, offset(start, 80)); await t.move([[1, offset(start, -10)], [2, offset(start, 130, 30)]]);
      expect(await camera(page)).toEqual(cam); expect(await geometry(page, b.id)).toEqual(g);
      await t.cancel(); await page.waitForTimeout(450);
      expect((await b.read()).items).toEqual(before.items);
      if (type === 'note') await expect(page.getByLabel('Sticky note text')).toBeVisible();
      else expect(await page.evaluate(id => window.openFridge.items.find(i => i.id === id).strokes.length, b.id)).toBe(0);
    } finally { await t.close(); }
  });
}

test('8 CSS px slop: stationary/subthreshold contact never moves item; drag commits only on release', async ({ page, request }) => {
  const b = await board(request, page), p = await center(page, b.id), g = await geometry(page, b.id), before = await b.read(), t = await fingers(page);
  try {
    await t.down(1, p); await t.move([[1, offset(p, 7)]]);
    expect(await geometry(page, b.id)).toEqual(g); expect(await b.read()).toEqual(before);
    await t.move([[1, offset(p, 40, 20)]]);
    expect((await geometry(page, b.id)).x).toBeGreaterThan(g.x);
    expect(await b.read()).toEqual(before);
    await t.up();
    await expect.poll(async () => (await b.read()).items.find(i => i.id === b.id).x).toBeGreaterThan(g.x);
    const saved = (await b.read()).items.find(i => i.id === b.id);
    await reloadLoaded(page); await expect.poll(() => geometry(page, b.id)).toMatchObject({ x: saved.x, y: saved.y });
  } finally { await t.close(); }
});

test('pinch clamps zoom to board cover minimum and close-up maximum without saving geometry', async ({ page, request }) => {
  const b = await board(request, page), before = await b.read(), seen = writes(page), t = await fingers(page);
  const viewport = await page.locator('#fridge-canvas').boundingBox();
  const minimumCover = Math.max(viewport.width / (before.bounds.maxX - before.bounds.minX), viewport.height / (before.bounds.maxY - before.bounds.minY));
  try {
    const p = { x: 220, y: 250 };
    await t.down(1, p); await t.down(2, offset(p, 100));
    await t.move([[1, offset(p, -190)], [2, offset(p, 310)]]);
    expect((await camera(page)).scale).toBe(3); await t.up();
    await t.down(1, { x: 100, y: 240 }); await t.down(2, { x: 900, y: 240 });
    await t.move([[1, { x: 496, y: 240 }], [2, { x: 504, y: 240 }]]);
    expect((await camera(page)).scale).toBeCloseTo(minimumCover, 8); await t.up();
    await unchanged(b, before, seen);
  } finally { await t.close(); }
});

test('fixed-screen actions stay >=44px at zoom limits and edges; accessible angle editor persists', async ({ page, request }) => {
  const b = await board(request, page), t = await fingers(page);
  try {
    // Use only public touch camera controls; do not assign camera or item state.
    for (const target of [3, 0.25]) {
      await t.down(1, { x: 200, y: 220 }); await t.down(2, { x: 900, y: 220 });
      const distance = target === 3 ? 1050 : 8;
      await t.move([[1, { x: 550 - distance / 2, y: 220 }], [2, { x: 550 + distance / 2, y: 220 }]]); await t.up();
      // A second zoom step reaches the upper clamp from a unit camera.
      if (target === 3 && (await camera(page)).scale < 3) {
        await t.down(1, { x: 400, y: 220 }); await t.down(2, { x: 600, y: 220 });
        await t.move([[1, { x: 100, y: 220 }], [2, { x: 900, y: 220 }]]); await t.up();
      }
      // Pinch may move the item offscreen; pan its projected center back to an edge.
      const projected = await center(page, b.id);
      await t.down(1, { x: 40, y: 400 });
      await t.move([[1, { x: 40 + 100 - projected.x, y: 400 + 160 - projected.y }]]); await t.up();
      const c = await center(page, b.id); await page.touchscreen.tap(c.x, c.y);
      await expect(actions(page)).toBeVisible();
      const boxes = await actions(page).getByRole('button').evaluateAll(nodes => nodes.map(n => {
        const r = n.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === n };
      }));
      expect(boxes.length).toBeGreaterThan(0);
      for (const r of boxes) { expect(r.width).toBeGreaterThanOrEqual(44); expect(r.height).toBeGreaterThanOrEqual(44); expect(r.x).toBeGreaterThanOrEqual(0); expect(r.x + r.width).toBeLessThanOrEqual(1100); expect(r.y).toBeGreaterThanOrEqual(0); expect(r.y + r.height).toBeLessThanOrEqual(800); expect(r.hit).toBe(true); }
      const layout = await page.evaluate(() => {
        const a = document.querySelector('#touch-item-actions').getBoundingClientRect(), h = document.querySelector('.access-bar')?.getBoundingClientRect(), tray = document.querySelector('#kit-tray')?.getBoundingClientRect();
        return { headerClear: !h || a.top >= h.bottom, trayClear: !tray || a.bottom <= tray.top || a.right <= tray.left || a.left >= tray.right };
      });
      expect(layout).toEqual({ headerClear: true, trayClear: true });
    }
    await actions(page).getByRole('button', { name: 'Rotate item', exact: true }).click();
    const slider = page.getByRole('slider', { name: 'Item rotation', exact: true });
    await expect(slider).toBeFocused(); await slider.press('Home'); await slider.press('ArrowRight');
    await page.getByRole('button', { name: 'Done rotating', exact: true }).click();
    await expect.poll(async () => (await b.read()).items.find(i => i.id === b.id).rotation).toBeCloseTo(-179 * Math.PI / 180, 3);
  } finally { await t.close(); }
});

test('DOM Delete item activates on deliberate UP, cancel preserves, completed tap persists deletion', async ({ page, request }) => {
  const b = await board(request, page), p = await center(page, b.id), t = await fingers(page);
  try {
    await page.touchscreen.tap(p.x, p.y);
    const button = actions(page).getByRole('button', { name: 'Delete item', exact: true });
    const rect = await button.boundingBox(); expect(rect).toBeTruthy(); const d = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    await t.down(1, d); expect(await geometry(page, b.id)).toBeTruthy(); expect((await b.read()).items.some(i => i.id === b.id)).toBe(true);
    await t.cancel(); expect(await geometry(page, b.id)).toBeTruthy();
    await page.touchscreen.tap(d.x, d.y);
    await expect.poll(async () => (await b.read()).items.some(i => i.id === b.id)).toBe(false);
    await reloadLoaded(page); await expect.poll(() => geometry(page, b.id)).toBeUndefined();
  } finally { await t.close(); }
});

test('native context menu suppression is canvas-only, not the note textarea', async ({ page, request }) => {
  const b = await board(request, page, 'note'), p = await center(page, b.id);
  // Cancellation/defaultPrevented is observable DOM behavior, not handler presence.
  const cancelled = await page.locator('#fridge-canvas').evaluate(el => !el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
  expect(cancelled).toBe(true);
  await page.touchscreen.tap(p.x, p.y); await actions(page).getByRole('button', { name: 'Edit note', exact: true }).click();
  const editor = page.getByLabel('Sticky note text');
  expect(await editor.evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))).toBe(true);
});

test('selecting a non-top item never reorders the stack or advances server revision', async ({ page, request }) => {
  const b = await board(request, page), first = (await b.read()).items.find(i => i.id === b.id);
  await b.patch([{ type: 'item.add', item: { ...first, id: 'second-touch-letter', label: 'B', x: first.x + 140 } }]);
  await reloadLoaded(page); await unlock(page); await closeTray(page);
  const before = await b.read(), seen = writes(page), order = await page.evaluate(() => window.openFridge.items.map(i => i.id));
  const p = await center(page, b.id); await page.touchscreen.tap(p.x, p.y);
  await expect(actions(page)).toBeVisible();
  expect(await page.evaluate(() => window.openFridge.items.map(i => i.id))).toEqual(order);
  await unchanged(b, before, seen);
});

for (const cause of ['lostcapture', 'blur']) {
  test(`${cause}: lifecycle boundary rolls back unsaved real-touch drag and permits a new selection`, async ({ page, request }) => {
    const b = await board(request, page), p = await center(page, b.id), before = await b.read(), g = await geometry(page, b.id), seen = writes(page), t = await fingers(page);
    try {
      await page.locator('#fridge-canvas').evaluate(el => el.addEventListener('pointerdown', e => el.dataset.acceptancePointer = String(e.pointerId), { once: true }));
      await t.down(1, p); await t.move([[1, offset(p, 50, 20)]]);
      expect(await geometry(page, b.id)).not.toEqual(g);
      if (cause === 'lostcapture') {
        await page.locator('#fridge-canvas').evaluate(el => el.releasePointerCapture(Number(el.dataset.acceptancePointer)));
        // Pending capture changes dispatch lostpointercapture on the NEXT pointer event.
        await t.move([[1, offset(p, 51, 20)]]);
      } else {
        // Headless Chromium keeps tabs focused/visible, even after bringToFront.
        // This is a DOM lifecycle stimulus, not physical OS backgrounding proof.
        await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      }
      await expect.poll(() => geometry(page, b.id)).toEqual(g);
      await t.up(); await unchanged(b, before, seen);
      await page.touchscreen.tap(p.x, p.y); await expect(actions(page)).toBeVisible();
    } finally { await t.close(); }
  });
}

test('blur without old UP: fresh CDP contact must recover selection and hold', async ({ page, request }) => {
  const b = await board(request, page), p = await center(page, b.id), before = await b.read(), g = await geometry(page, b.id), seen = writes(page), t = await fingers(page);
  const fresh = await fingers(page);
  try {
    await page.evaluate(() => { window.acceptanceEvents = []; for (const name of ['pointerdown','pointerup','pointercancel']) document.addEventListener(name, e => window.acceptanceEvents.push([name,e.pointerId])); });
    await t.down(1, p); await t.move([[1, offset(p, 40)]]);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    expect(await geometry(page, b.id)).toEqual(g);
    // No old UP/cancel: a separate CDP session sends only the fresh contact.
    await fresh.down(9, p); await fresh.up();
    await unchanged(b, before, seen);
    console.log('background CDP events', JSON.stringify(await page.evaluate(() => ({ events: window.acceptanceEvents, contacts: [...window.openFridge.touch.contacts.keys()] }))));
    await expect(actions(page)).toBeVisible();
    await fresh.down(10, p); await page.waitForTimeout(460);
    console.log('background fresh hold', JSON.stringify(await page.evaluate(() => ({ events: window.acceptanceEvents, contacts: [...window.openFridge.touch.contacts.keys()], gesture: window.openFridge.touch.gesture?.mode ?? null, timer: window.openFridge.touch.holdTimer ?? null }))));
    await expect(actions(page)).toHaveAttribute('aria-label', /Rotation ready/);
    await fresh.up(); await unchanged(b, before, seen);
  } finally { await fresh.close(); await t.close(); }
});

for (const invalidation of ['signout', 'delete', 'lock']) {
  test(`${invalidation} during twist invalidates preview without stale saves/recreation`, async ({ page, request }) => {
    const b = await board(request, page), p = await center(page, b.id), before = await b.read(), t = await fingers(page);
    try {
      await t.down(1, p); await page.waitForTimeout(460); await t.down(2, offset(p, 100)); await t.move([[2, offset(p, 60, 80)]]);
      if (invalidation === 'signout') await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      else {
        await b.patch([invalidation === 'delete' ? { type: 'item.delete', id: b.id } : { type: 'item.setLocked', id: b.id, locked: true }]);
        await expect.poll(() => page.evaluate(({ id, kind }) => {
          const i = window.openFridge.items.find(i => i.id === id); return kind === 'delete' ? !i : i?.locked;
        }, { id: b.id, kind: invalidation }), { timeout: 15000 }).toBe(true);
      }
      const invalidated = await b.read(), seen = writes(page);
      await t.move([[2, offset(p, -80, 50)]]); await t.up(); await unchanged(b, invalidated, seen);
      const item = (await b.read()).items.find(i => i.id === b.id);
      if (invalidation === 'delete') expect(item).toBeUndefined();
      else expect(item.rotation).toBe(before.items.find(i => i.id === b.id).rotation);
    } finally { await t.close(); }
  });
}
