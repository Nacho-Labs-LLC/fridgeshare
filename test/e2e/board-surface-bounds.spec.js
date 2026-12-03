const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// A private real backend, never the shared manual-review demo.
let child, base, dataDir;
test.use({ hasTouch: true });
test.beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'fridge-item-bounds-'));
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), {
    env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: dataDir,
      FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_RESET_MS: '3600000' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  base = await new Promise((resolve, reject) => {
    child.once('message', m => resolve(`http://127.0.0.1:${m.port}`));
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Bounds fixture exited ${code}`)));
  });
});
test.afterEach(async () => {
  if (child && child.exitCode === null) {
    const done = new Promise(resolve => child.once('exit', resolve));
    child.kill(); await done;
  }
  if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
});
const frames = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const geometry = (page, id) => page.evaluate(id => {
  const item = window.openFridge.items.find(i => i.id === id);
  return item && { x: item.x, y: item.y, width: item.width, height: item.height, rotation: item.rotation };
}, id);
async function ready(page) {
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await page.waitForFunction(() => window.openFridge?.demoViewInitialized && window.openFridge.items.length && !window.openFridge.hasUnsavedLocalChanges);
  // Close the actual tray; do not remove overlays or rewrite item/camera state.
  if (!await page.locator('#kit-tray').evaluate(e => e.classList.contains('is-collapsed'))) {
    await page.getByRole('tab', { selected: true }).click();
  }
  await frames(page);
}
async function expectGeometry(page, id, expected) {
  const actual = await geometry(page, id);
  for (const key of Object.keys(expected)) expect(actual[key], `${id}: stable ${key}`).toBeCloseTo(expected[key], 0);
}
async function drag(page, from, to, touch) {
  for (const point of [from, to]) expect(await page.evaluate(p => document.elementFromPoint(p.x, p.y)?.id, point), 'exposed canvas contact').toBe('fridge-canvas');
  if (!touch) {
    await page.mouse.move(from.x, from.y); await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 16 });
    await frames(page);
    // Finish with a near-stationary real movement, not a fling. Physics inertia
    // is a separate contract; this regression checks deliberate placement.
    await page.mouse.move(to.x + 0.001, to.y + 0.001);
    await frames(page); await page.mouse.up(); await frames(page);
    return;
  }
  const cdp = await page.context().newCDPSession(page);
  const dispatch = async (type, touchPoints) => {
    await cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    // Chromium otherwise coalesces contacts and can lose the last movement.
    await frames(page);
  };
  try {
    await dispatch('touchStart', [{ id: 1, ...from }]);
    for (let step = 1; step <= 12; step++) await dispatch('touchMove', [{ id: 1,
      x: from.x + (to.x - from.x) * step / 12, y: from.y + (to.y - from.y) * step / 12 }]);
    await dispatch('touchEnd', []);
  } finally {
    await dispatch('touchCancel', []).catch(() => {}); await cdp.detach();
  }
}

for (const input of ['mouse', 'touch']) for (const type of ['note', 'polaroid', 'dryEraseBoard']) {
  test(`${input}: ${type} stays in negative top/left surface after release, save, reload, resize and pan`, async ({ page, request }) => {
    test.setTimeout(45000);
    await page.setViewportSize(input === 'touch' ? { width: 390, height: 844 } : { width: 1920, height: 1080 });
    // Focused independent fixture: add a visitor item through the real backend
    // at the origin. Seed layout is not the bounds oracle and remains unchanged.
    const board = await (await request.get(`${base}/api/boards/demo-board`)).json();
    const source = board.items.find(i => i.type === type && !i.locked);
    const added = await request.patch(`${base}/api/boards/demo-board`, { data: {
      generation: board.generation, opId: 'bounds-fixture', ops: [{ type: 'item.add',
        item: { ...source, id: 'bounds-target', x: 0, y: 0, rotation: 0 } }],
    } });
    expect(added.ok()).toBe(true);
    await page.goto(base); await ready(page);
    const placement = await page.evaluate(() => {
      const f = window.openFridge, r = f.canvas.getBoundingClientRect();
      // Explicit initial camera fixture; all drag/release and later pan input is
      // native, with exposed-contact and negative-world assertions below.
      f.camera = { scale: innerWidth < 500 ? 0.7 : 1, x: innerWidth < 500 ? -350 : -600, y: -500 };
      f.clampCamera();
      const item = f.items.find(i => i.id === 'bounds-target');
      const p = f.worldToViewport(item), q = f.worldToViewport({x:-150,y:-150});
      const to = {x:r.left+q.x,y:r.top+q.y};
      const world = f.viewportToWorld({ x: to.x - r.left, y: to.y - r.top });
      return { id: item.id, locked: item.locked, from: { x: r.left + p.x, y: r.top + p.y }, to, world };
    });
    await frames(page);
    expect(placement.locked).toBe(false);
    expect(placement.world.x, 'drop must really be left of world origin').toBeLessThan(-10);
    expect(placement.world.y, 'drop must really be above world origin').toBeLessThan(-10);
    await drag(page, placement.from, placement.to, input === 'touch');
    // The bug occurs on release/next render, not while the pointer is held.
    await page.waitForTimeout(1400); await frames(page);
    const placed = await geometry(page, placement.id);
    expect(placed.x, 'released item must not snap to its positive half-width').toBeLessThan(-10);
    expect(placed.y, 'released item must not snap to its positive half-height').toBeLessThan(-10);
    const serverItem = async () => {
      const response = await request.get(`${base}/api/boards/demo-board`);
      expect(response.ok()).toBe(true);
      return (await response.json()).items.find(i => i.id === placement.id);
    };
    await expect.poll(async () => (await serverItem()).x).toBeCloseTo(placed.x, 0);
    await expect.poll(async () => (await serverItem()).y).toBeCloseTo(placed.y, 0);
    await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
    await page.reload(); await ready(page); await frames(page);
    await expectGeometry(page, placement.id, placed);
    await page.setViewportSize(input === 'touch' ? { width: 844, height: 390 } : { width: 1440, height: 900 });
    await page.waitForTimeout(400); await frames(page);
    await expectGeometry(page, placement.id, placed);
    const panPoint = await page.evaluate(() => {
      for (let y = 180; y < innerHeight - 40; y += 30) for (let x = 40; x < innerWidth - 40; x += 30) {
        if (document.elementFromPoint(x, y)?.id === 'fridge-canvas') return { x, y };
      }
      return null;
    });
    expect(panPoint, 'unobstructed real wheel-pan position').not.toBeNull();
    const beforePan = await page.evaluate(() => ({ ...window.openFridge.camera }));
    await page.mouse.move(panPoint.x, panPoint.y); await page.mouse.wheel(160, 120); await frames(page);
    await expect.poll(() => page.evaluate(() => ({ ...window.openFridge.camera }))).not.toEqual(beforePan);
    await expectGeometry(page, placement.id, placed);
    await page.mouse.wheel(-160, -120); await frames(page);
    await expectGeometry(page, placement.id, placed);
    const persisted = await serverItem();
    expect(persisted.x).toBeCloseTo(placed.x, 0); expect(persisted.y).toBeCloseTo(placed.y, 0);
  });
}
