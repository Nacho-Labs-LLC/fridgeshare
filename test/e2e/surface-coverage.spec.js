const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// Private ephemeral backend: no shared preview, board edits, or fixture changes.
let child, base, dataDir;
test.use({ hasTouch: true });
test.beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'fridge-surface-'));
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), {
    env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: dataDir,
      FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_RESET_MS: '3600000' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  base = await new Promise((resolve, reject) => {
    child.once('message', message => resolve(`http://127.0.0.1:${message.port}`));
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Surface fixture exited ${code}`)));
  });
});
test.afterAll(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
});

const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const camera = page => page.evaluate(() => ({ ...window.openFridge.camera }));

async function isolateBackground(page) {
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await page.waitForFunction(() => window.openFridge?.demoViewInitialized && window.openFridge.items.length);
  await page.evaluate(() => {
    const f = window.openFridge;
    // Leave the production RAF/render, camera transforms, background and texture
    // helpers intact. Suppress foreground painting only, without removing items
    // or changing their geometry (resize still uses the real demo framing).
    for (const item of f.items) item.draw = () => {};
    f.drawHandle = () => {};
    // The perimeter is a world-space foreground decoration, not surface texture.
    f.drawBoardEdges = () => {};
    f.touch.drawSelection = () => {};
    f.invalidatePaint(); // Test-only painter replacement must request a new frame.
  });
  await frame(page);
}

async function coverage(page, label) {
  const measurements = await page.evaluate(async () => {
    const f = window.openFridge;
    const settled = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await settled();
    const width = f.canvas.width, height = f.canvas.height;
    const dpr = width / f.width;
    const size = Math.floor(Math.min(96 * dpr, width / 4, height / 4));
    const inset = Math.round(28 * dpr);
    const xs = [inset, Math.floor((width - size) / 2), width - size - inset];
    const ys = [inset, Math.floor((height - size) / 2), height - size - inset];
    const patches = [[0,0,'top-left'],[1,0,'top'],[2,0,'top-right'],[0,1,'left'],
      [2,1,'right'],[0,2,'bottom-left'],[1,2,'bottom'],[2,2,'bottom-right']]
      .map(([x,y,name]) => ({ x: xs[x], y: ys[y], name }));
    const textured = f.ctx.getImageData(0, 0, width, height).data;
    let transparent = 0;
    for (let i = 3; i < textured.length; i += 4) if (textured[i] !== 255) transparent++;
    // A gradient can be fully opaque while the actual surface texture ends at
    // the world bounds. Compare real rendered frames with/without the genuine
    // texture layer; never synthesize pixels or intercept getImageData().
    const texture = f.drawSurfaceTexture;
    let plain;
    try {
      f.drawSurfaceTexture = () => {};
      f.invalidatePaint();
      await settled();
      plain = f.ctx.getImageData(0, 0, width, height).data;
    } finally {
      f.drawSurfaceTexture = texture;
      f.invalidatePaint();
      await settled();
    }
    return { transparent, patches: patches.map(({ x, y, name }) => {
      let affected = 0;
      for (let py = y; py < y + size; py++) for (let px = x; px < x + size; px++) {
        const i = (py * width + px) * 4;
        if (Math.max(...[0,1,2].map(c => Math.abs(textured[i+c] - plain[i+c]))) > 1) affected++;
      }
      return { name, texturedFraction: affected / (size * size) };
    }) };
  });
  expect.soft(measurements.transparent, `${label}: transparent canvas pixels`).toBe(0);
  for (const patch of measurements.patches) {
    expect.soft(patch.texturedFraction, `${label}: actual texture at ${patch.name}`).toBeGreaterThan(0.02);
  }
}

const viewports = [
  { width: 390, height: 844 }, { width: 844, height: 390 },
  { width: 1440, height: 900 }, { width: 1920, height: 1080 },
];

for (const viewport of viewports) {
  test(`surface covers ${viewport.width}x${viewport.height} after pan, pinch, resize and every theme`, async ({ page, request }) => {
    test.setTimeout(90_000);
    const writes = [];
    page.on('request', r => {
      if (['POST','PATCH','PUT','DELETE'].includes(r.method()) && /\/api\//.test(r.url())) writes.push(`${r.method()} ${r.url()}`);
    });
    const readBoard = async () => {
      const response = await request.get(`${base}/api/boards/demo-board`);
      expect(response.ok()).toBe(true);
      return response.json();
    };
    const original = await readBoard();
    await page.setViewportSize(viewport);
    await page.goto(base);
    await isolateBackground(page);
    await coverage(page, 'initial real demo framing');
    await page.evaluate(() => {
      const f = window.openFridge;
      window.surfaceCoverageReference = f.ctx.getImageData(0, 0, f.canvas.width, f.canvas.height).data;
    });
    const expectCameraIndependent = async label => {
      await frame(page);
      const changed = await page.evaluate(() => {
        const f = window.openFridge;
        const actual = f.ctx.getImageData(0, 0, f.canvas.width, f.canvas.height).data;
        return actual.reduce((n, value, i) => n + Number(value !== window.surfaceCoverageReference[i]), 0);
      });
      expect.soft(changed, `${label}: background pixels must not follow the camera`).toBe(0);
    };

    // Real browser wheel input must reach the canvas and change its camera.
    const point = await page.evaluate(() => {
      for (let y = 140; y < innerHeight - 100; y += 30) {
        for (let x = 95; x < innerWidth - 95; x += 30) {
          if ([-75, 0, 75].every(dx => document.elementFromPoint(x + dx, y)?.id === 'fridge-canvas')) return { x, y };
        }
      }
      return null;
    });
    expect(point, 'three exposed canvas contact positions').not.toBeNull();
    const beforePan = await camera(page);
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(130, 170);
    await expect.poll(() => camera(page)).not.toEqual(beforePan);
    await coverage(page, 'wheel pan');
    await expectCameraIndependent('wheel pan');

    // Start above minimum cover so this is a genuine shrinking pinch on phones too.
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -400); await frame(page);
    await page.keyboard.up('Control');
    // Chromium-native two-contact input, not direct handleTouch/helper calls.
    const cdp = await page.context().newCDPSession(page);
    const beforePinch = await camera(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
        { id: 1, x: point.x - 75, y: point.y }, { id: 2, x: point.x + 75, y: point.y },
      ] });
      await frame(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
        { id: 1, x: point.x - 15, y: point.y }, { id: 2, x: point.x + 15, y: point.y },
      ] });
      await frame(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await expect.poll(() => page.evaluate(() => window.openFridge.camera.scale)).toBeLessThan(beforePinch.scale);
    } finally {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {});
      await cdp.detach();
    }
    await coverage(page, 'native pinch zoom out');
    await expectCameraIndependent('native pinch zoom out');

    const themes = await page.evaluate(() => window.FridgeThemes.FRIDGE_SURFACE_THEMES.map(t => t.id));
    expect(themes).toEqual(['classic-white','brushed-stainless','retro-mint','warm-cream','slightly-worn-white']);
    // Boundary pixel probes use legal full-canvas framing at nominal/minimum cover.
    for (const scale of [1, 'cover']) for (const edge of ['negative', 'positive']) {
      await page.evaluate(({ scale, edge }) => {
        const f = window.openFridge, b = f.getState().bounds;
        const cover = Math.max(f.width / (b.maxX-b.minX), f.height / (b.maxY-b.minY));
        const actual = scale === 'cover' ? cover : Math.max(scale, cover);
        Object.assign(f.camera, { scale: actual,
          x: edge === 'negative' ? b.minX : b.maxX-f.width/actual,
          y: edge === 'negative' ? b.minY : b.maxY-f.height/actual });
      }, { scale, edge });
      for (const theme of themes) {
        await page.evaluate(theme => { window.openFridge.currentSurfaceTheme = theme; }, theme);
        await coverage(page, `${theme}, scale ${scale}, ${edge} origin`);
      }
    }
    await page.setViewportSize({ width: viewport.height, height: viewport.width });
    await frame(page);
    for (const theme of themes) {
      await page.evaluate(theme => { window.openFridge.currentSurfaceTheme = theme; }, theme);
      await coverage(page, `${theme}, resized/orientation changed`);
    }
    expect(writes, 'camera/theme pixel probes must not write the backend').toEqual([]);
    expect(await readBoard(), 'board revision and all item geometry remain unchanged').toEqual(original);
  });
}

test.describe('high-density canvas', () => {
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  test('texture and opacity reach every physical edge at DPR 2 in demo and ordinary rendering', async ({ page }) => {
    await page.goto(base);
    await isolateBackground(page);
    await page.evaluate(() => {
      const f = window.openFridge, b = f.getState().bounds;
      Object.assign(f.camera, { x: b.minX, y: b.minY,
        scale: Math.max(f.width/(b.maxX-b.minX),f.height/(b.maxY-b.minY)) });
    });
    const themes = await page.evaluate(() => window.FridgeThemes.FRIDGE_SURFACE_THEMES.map(t => t.id));
    for (const demo of [true, false]) for (const theme of themes) {
      await page.evaluate(({ demo, theme }) => {
        // Browser-local mode/theme boundary; never persisted.
        window.openFridge.demo = demo;
        window.openFridge.currentSurfaceTheme = theme;
      }, { demo, theme });
      await coverage(page, `DPR 2 ${demo ? 'demo' : 'non-demo'}, ${theme}, minimum zoom`);
    }
  });
});
