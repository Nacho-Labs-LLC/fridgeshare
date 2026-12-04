const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// Real Chromium against a disposable api-fixture child with throwaway data dirs.
// Never points at a live preview/board.
async function fixture(page) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'idle-rendering-'));
  const child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), [], {
    cwd: path.resolve(__dirname, '../..'),
    env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: path.join(root, 'demo'),
      FRIDGE_DATA_DIR: path.join(root, 'private/fridges'), FRIDGE_UPLOAD_DIR: path.join(root, 'private/uploads'),
      BOARD_DIRECTORY_PATH: path.join(root, 'private/boards.json'), FRIDGE_WRITE_RATE_LIMIT: '10000',
      FRIDGE_ANALYTICS_SITE_ID: '', FRIDGE_ANALYTICS_ORIGIN: '' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  async function close() {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill(); await exited;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Fixture timeout: ${logs}`)), 10000);
      child.once('message', message => { clearTimeout(timer); resolve(message.port); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Fixture exited: ${logs}`)); });
    });
    await page.goto(`http://127.0.0.1:${port}`);
    await expect.poll(() => page.evaluate(() => Boolean(window.openFridge?.canEdit && window.openFridge.lastSeenRevision !== null))).toBe(true);
    // Keep automatic polling off: remote updates below use explicit real HTTP polls.
    await page.evaluate(() => {
      const c = window.openFridge;
      clearInterval(c.syncTimer);
      const counts = window.__idle = { background: 0, draws: 0 };
      const background = c.drawBackground.bind(c);
      c.drawBackground = () => { counts.background++; return background(); };
      for (const klass of Object.values(window.FridgeItems)) {
        const proto = klass && klass.prototype;
        if (!proto || !Object.prototype.hasOwnProperty.call(proto, 'draw')) continue;
        const draw = proto.draw;
        proto.draw = function (...args) { counts.draws++; return draw.apply(this, args); };
      }
    });
    return { close };
  } catch (error) { await close(); throw error; }
}

const counts = page => page.evaluate(() => ({ ...window.__idle, ...window.openFridge.paintStats }));
async function settle(page) {
  let previous = -1, stable = 0;
  for (let i = 0; i < 60 && stable < 4; i++) {
    await page.waitForTimeout(150);
    const { background } = await counts(page);
    stable = background === previous ? stable + 1 : 0;
    previous = background;
  }
  expect(stable, 'board must reach an idle state').toBeGreaterThanOrEqual(4);
}
// Idle-suppressed pixels must equal a forced full repaint (no stale pixels).
async function expectNoStalePixels(page, label) {
  await settle(page);
  const diff = await page.evaluate(async () => {
    const c = window.openFridge, canvas = c.canvas, ctx = canvas.getContext('2d');
    const read = () => ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const before = read();
    c.invalidatePaint();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const after = read();
    let bad = 0;
    for (let i = 0; i < before.length; i += 4) {
      if (Math.abs(before[i] - after[i]) + Math.abs(before[i + 1] - after[i + 1]) + Math.abs(before[i + 2] - after[i + 2]) > 24) bad++;
    }
    return bad;
  });
  expect(diff, `${label}: stale pixels vs forced repaint`).toBeLessThan(40);
  await settle(page);
}
async function wakes(page, label, action) {
  await settle(page);
  const before = await counts(page);
  await action();
  await expect.poll(async () => (await counts(page)).background, { message: `${label} must repaint` }).toBeGreaterThan(before.background);
  await expectNoStalePixels(page, label);
}
const screenOf = (page, selector) => page.evaluate(selector => {
  const c = window.openFridge, rect = c.canvas.getBoundingClientRect();
  const item = typeof selector === 'string' ? c.items.find(i => i.id === selector) : c.items[selector];
  const p = c.worldToViewport({ x: item.x, y: item.y });
  return { x: rect.left + p.x, y: rect.top + p.y, id: item.id };
}, selector);

test('idle board stops painting; every visible change wakes and leaves correct pixels', async ({ page }) => {
  test.setTimeout(120000);
  const f = await fixture(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await test.step('idle drawBackground/item.draw counts stop after settling while rAF stays alive', async () => {
      await settle(page);
      const a = await counts(page);
      await page.waitForTimeout(1000);
      const b = await counts(page);
      expect(b.background - a.background).toBe(0);
      expect(b.draws - a.draws).toBe(0);
      expect(b.frames - a.frames, 'rAF watcher stays alive').toBeGreaterThan(20);
      expect(b.skipped - a.skipped).toBeGreaterThan(20);
    });

    // Park a movable, fully visible note-free target: first non-locked visible item.
    const target = await page.evaluate(() => {
      const c = window.openFridge, rect = c.canvas.getBoundingClientRect();
      const item = c.items.find(i => i.type === 'note' && !i.locked && (() => {
        const p = c.worldToViewport({ x: i.x, y: i.y });
        return p.x > 120 && p.x < rect.width - 120 && p.y > 120 && p.y < rect.height - 120;
      })());
      return item ? item.id : null;
    });
    expect(target, 'fixture has a visible movable note').toBeTruthy();

    await test.step('hover wakes and unhover restores', async () => {
      const at = await screenOf(page, target);
      await wakes(page, 'hover', () => page.mouse.move(at.x, at.y));
      expect(await page.evaluate(id => window.openFridge.items.find(i => i.id === id).isHovered, target)).toBe(true);
      await wakes(page, 'unhover', () => page.mouse.move(2, 2));
    });

    await test.step('drag wakes, toss animates then settles', async () => {
      const at = await screenOf(page, target);
      const start = await page.evaluate(() => window.__idle.background);
      await page.mouse.move(at.x, at.y);
      await page.mouse.down();
      await page.mouse.move(at.x + 60, at.y + 30, { steps: 6 });
      await page.mouse.up();
      await expect.poll(() => counts(page).then(c => c.background - start)).toBeGreaterThan(3);
      const moved = await screenOf(page, target);
      expect(Math.hypot(moved.x - at.x, moved.y - at.y)).toBeGreaterThan(20);
      await page.mouse.move(2, 2);
      await expectNoStalePixels(page, 'drag');
    });

    await test.step('wheel pan and ctrl-wheel zoom wake', async () => {
      // The accepted source cards can cover the former fixed (400,300) point.
      // Wheel input must actually hit the canvas, not its fixed link overlay.
      const point = await page.evaluate(() => {
        for (let y=160;y<innerHeight-150;y+=30) for(let x=60;x<innerWidth-60;x+=30)
          if(document.elementFromPoint(x,y)===window.openFridge.canvas) return {x,y};
      });
      expect(point).toBeTruthy();
      await page.mouse.move(point.x, point.y);
      await page.keyboard.down('Control');
      await wakes(page, 'zoom', () => page.mouse.wheel(0, -300));
      await page.keyboard.up('Control');
      const cam = await page.evaluate(() => ({ ...window.openFridge.camera }));
      expect(cam.scale).toBeGreaterThan(1);
      await wakes(page, 'pan', () => page.mouse.wheel(60, 40));
      const panned = await page.evaluate(() => ({ ...window.openFridge.camera }));
      expect(panned.x !== cam.x || panned.y !== cam.y).toBe(true);
      await page.keyboard.down('Control');
      await wakes(page, 'zoom back', () => page.mouse.wheel(0, 300));
      await page.keyboard.up('Control');
      await page.evaluate(() => window.openFridge.focusCameraOnItems?.());
    });

    await test.step('text edit wakes and committed text paints', async () => {
      await page.evaluate(id => window.openFridge.focusCameraOnItems?.() && id, target);
      await settle(page);
      await wakes(page, 'edit text', async () => {
        await page.evaluate(id => window.openFridge.enterNoteEditMode(window.openFridge.items.find(i => i.id === id)), target);
        await page.locator('textarea.note-edit-overlay').fill('idle paint wake');
        await page.evaluate(() => window.openFridge.exitNoteEditMode());
      });
      expect(await page.evaluate(id => window.openFridge.items.find(i => i.id === id).text, target)).toBe('idle paint wake');
    });

    await test.step('new emoji and letter wake', async () => {
      const n = await page.evaluate(() => window.openFridge.items.length);
      await wakes(page, 'new emoji', () => page.evaluate(() => window.openFridge.addEmojiSticker('🙂')));
      await wakes(page, 'new letter', async () => {
        const button = page.getByRole('button', { name: 'Add Z magnet', exact: true });
        if (!await button.isVisible()) await page.getByRole('tab', { name: 'Letters', exact: true }).click();
        await button.click();
      });
      expect(await page.evaluate(() => window.openFridge.items.length)).toBe(n + 2);
    });

    await test.step('remote edit applied by a real HTTP poll wakes', async () => {
      await page.evaluate(() => window.openFridge.flushPatchOps());
      await wakes(page, 'remote edit', () => page.evaluate(async id => {
        const c = window.openFridge;
        const other = new window.FridgeStorage.BoardPersistence({ boardId: 'demo-board', generation: c.persistence.generation });
        await other.saveOps({ baseRevision: c.lastSeenRevision, clientId: 'other-client', opId: 'idle-remote-edit',
          ops: [{ type: 'item.update', id, patch: { text: 'from another client' } }] });
        await c.pollRemoteState();
      }, target));
      expect(await page.evaluate(id => window.openFridge.items.find(i => i.id === id).text, target)).toBe('from another client');
    });

    await test.step('image completion wakes', async () => {
      await settle(page);
      const before = await counts(page);
      const id = await page.evaluate(async () => {
        const c = window.openFridge, canvas = document.createElement('canvas');
        canvas.width = canvas.height = 64;
        const g = canvas.getContext('2d'); g.fillStyle = '#d33'; g.fillRect(0, 0, 64, 64);
        const photo = new window.FridgeItems.PolaroidItem({ id: 'idle-photo', x: c.camera.x + 200, y: c.camera.y + 200, width: 150, height: 180, src: canvas.toDataURL() });
        // Hold the load so the *completion* itself is the only change that follows.
        c.items.push(photo);
        return photo.id;
      });
      await expect.poll(async () => (await counts(page)).background).toBeGreaterThan(before.background);
      await expect.poll(() => page.evaluate(id => window.openFridge.items.find(i => i.id === id).imageLoaded, id)).toBe(true);
      await expectNoStalePixels(page, 'image completion');
    });

    await test.step('live whiteboard stroke and stroke deletion paint', async () => {
      const boardId = await page.evaluate(() => {
        const c = window.openFridge;
        c.addDryEraseBoard();
        const board = c.items.at(-1), visible = c.getVisibleCanvasRect();
        const center = c.viewportToWorld({ x: (visible.left + visible.right) / 2, y: (visible.top + visible.bottom) / 2 });
        board.x = center.x; board.y = center.y;
        board.vx = board.vy = board.angularVelocity = 0;
        return board.id;
      });
      await settle(page);
      await page.evaluate(id => window.openFridge.enterBoardDrawMode(window.openFridge.items.find(i => i.id === id)), boardId);
      const at = await screenOf(page, boardId);
      const before = await counts(page);
      await page.mouse.move(at.x - 40, at.y);
      await page.mouse.down();
      await page.mouse.move(at.x, at.y + 20, { steps: 5 });
      await page.mouse.move(at.x + 40, at.y, { steps: 5 });
      expect((await counts(page)).background).toBeGreaterThan(before.background);
      await page.mouse.up();
      expect(await page.evaluate(id => window.openFridge.items.find(i => i.id === id).strokes.length, boardId)).toBeGreaterThan(0);
      await page.evaluate(() => window.openFridge.exitBoardDrawMode());
      await expectNoStalePixels(page, 'stroke added');
      await wakes(page, 'stroke deletion', () => page.evaluate(id => window.openFridge.items.find(i => i.id === id).clearStrokes(), boardId));
      expect(await page.evaluate(id => window.openFridge.items.find(i => i.id === id).strokes.length, boardId)).toBe(0);
    });

    await test.step('emoji cache invalidation repaints and board returns to idle', async () => {
      await wakes(page, 'cache clear', () => page.evaluate(() => window.FridgeItems.EmojiRenderCache.clear()));
      const entries = await page.evaluate(() => window.FridgeItems.EmojiRenderCache.stats().entries);
      expect(entries).toBeGreaterThan(0);
      await settle(page);
    });

    await test.step('viewport resize wakes', async () => {
      await wakes(page, 'resize', () => page.setViewportSize({ width: 900, height: 640 }));
    });
    await test.step('same-size backing-store reset wakes', async () => {
      await wakes(page, 'same-size resize', () => page.evaluate(() => window.openFridge.handleResize()));
      expect(await page.evaluate(() => {
        const canvas = window.openFridge.canvas;
        return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((v, i) => i % 4 === 3 && v > 0);
      })).toBe(true);
    });
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('physics tail animates then settles without repainting forever', async ({ page }) => {
  const f = await fixture(page);
  try {
    await settle(page);
    const id = await page.evaluate(() => {
      const item = window.openFridge.items.find(i => !i.locked && i.type !== 'dryEraseBoard');
      item.drop({ x: 30, y: 12 });
      return item.id;
    });
    const start = await counts(page);
    await page.waitForTimeout(500);
    const mid = await counts(page);
    expect(mid.background - start.background, 'toss animates').toBeGreaterThan(5);
    await settle(page);
    const done = await counts(page);
    await page.waitForTimeout(800);
    const after = await counts(page);
    expect(after.background).toBe(done.background);
    expect(done.background - start.background, 'bounded repaint count').toBeLessThan(400);
    expect(await page.evaluate(id => window.openFridge.items.some(i => i.id === id), id)).toBe(true);
  } finally { await f.close(); }
});
