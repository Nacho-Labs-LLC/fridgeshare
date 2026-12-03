const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// Disposable fixture server with isolated demo data; never a preview URL.
let child, base, dir;
async function start() {
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), {
    env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: path.join(dir, 'demo'),
      FRIDGE_DATA_DIR: path.join(dir, 'ordinary'), BOARD_DIRECTORY_PATH: path.join(dir, 'ordinary', 'boards.json'),
      FRIDGE_UPLOAD_DIR: path.join(dir, 'ordinary', 'uploads'), FRIDGE_SUPERADMIN_PIN: '00123456',
      FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_RESET_MS: '3600000' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', c => { stderr += c; });
  base = await new Promise((resolve, reject) => {
    child.once('message', m => resolve(`http://127.0.0.1:${m.port}`));
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`fixture exited ${code}: ${stderr}`)));
  });
}
test.beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'fridge-emoji-cache-'));
  await start();
});
test.afterEach(async () => {
  if (child && child.exitCode === null) { const e = new Promise(r => child.once('exit', r)); child.kill(); await e; }
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

async function open(page) {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(base);
  await page.waitForFunction(() => window.openFridge?.items.length && window.FridgeItems?.EmojiRenderCache);
  return errors;
}

test('repeated draws hit the cache; emoji/size/DPR change invalidates; memory bounded', async ({ page }) => {
  const errors = await open(page);
  const r = await page.evaluate(() => {
    const { EmojiSticker, EmojiRenderCache: cache } = window.FridgeItems;
    cache.clear();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 400;
    const ctx = canvas.getContext('2d');
    let main = 0;
    const orig = ctx.fillText.bind(ctx);
    ctx.fillText = (...a) => { main++; return orig(...a); };
    const item = new EmojiSticker({ x: 200, y: 200, width: 100, height: 100, emoji: '🍎' });
    const run = (n, dpr) => {
      for (let i = 0; i < n; i++) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        item.x = 150 + i; item.rotation = i * 0.01; item.draw(ctx);
      }
    };
    run(30, 2);
    const afterRepeat = { entries: cache.stats().entries, main };
    item.emoji = '🍌'; run(3, 2);
    const afterEmoji = cache.stats().entries;
    item.width = item.height = 140; run(3, 2);
    const afterSize = cache.stats().entries;
    run(3, 3);
    const afterDpr = cache.stats().entries;
    // sprite rendered something visible
    ctx.setTransform(2, 0, 0, 2, 0, 0); ctx.clearRect(0, 0, 400, 400);
    item.rotation = 0; item.x = item.y = 100; item.draw(ctx);
    const px = ctx.getImageData(0, 0, 400, 400).data;
    let painted = 0; for (let i = 3; i < px.length; i += 4) if (px[i] > 0) painted++;
    // bounded
    for (let i = 0; i < cache.limits.maxEntries * 2; i++) { item.emoji = String.fromCodePoint(0x1F300 + i); run(1, 2); }
    return { afterRepeat, afterEmoji, afterSize, afterDpr, painted, final: cache.stats(), limits: cache.limits, main };
  });
  expect(r.afterRepeat).toEqual({ entries: 1, main: 0 });
  expect(r.afterEmoji).toBe(2);
  expect(r.afterSize).toBe(3);
  expect(r.afterDpr).toBe(4);
  expect(r.painted).toBeGreaterThan(500);
  expect(r.final.entries).toBeLessThanOrEqual(r.limits.maxEntries);
  expect(r.final.pixels).toBeLessThanOrEqual(r.limits.maxPixels);
  expect(errors).toEqual([]);
});

test('fallback works without canvas sprite support and delete control is real', async ({ page }) => {
  const errors = await open(page);
  const r = await page.evaluate(() => {
    const { EmojiSticker, EmojiRenderCache: cache } = window.FridgeItems;
    cache.clear();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 300;
    const ctx = canvas.getContext('2d');
    const item = new EmojiSticker({ x: 150, y: 150, width: 100, height: 100, emoji: '🍎' });
    const count = () => ctx.getImageData(0, 0, 300, 300).data.reduce((n, v, i) => n + (i % 4 === 3 && v > 0 ? 1 : 0), 0);
    const realCreate = document.createElement;
    document.createElement = () => { throw new Error('no canvas'); };
    item.draw(ctx);
    document.createElement = realCreate;
    const fallbackPainted = count();
    const entriesAfterFallback = cache.stats().entries;
    ctx.clearRect(0, 0, 300, 300);
    item.draw(ctx);
    const cachedPainted = count();
    ctx.clearRect(0, 0, 300, 300);
    item.isHovered = true; item.draw(ctx);
    const hoverPainted = count();
    item.readOnly = true; ctx.clearRect(0, 0, 300, 300); item.draw(ctx);
    const roPainted = count();
    return { fallbackPainted, entriesAfterFallback, cachedPainted, hoverPainted, roPainted,
      // real board: hover on first emoji shows control hit-test
      boardEmoji: window.openFridge.items.some(i => i.type === 'emoji') };
  });
  expect(r.entriesAfterFallback).toBe(0);
  expect(r.fallbackPainted).toBeGreaterThan(500);
  expect(Math.abs(r.cachedPainted - r.fallbackPainted) / r.fallbackPainted).toBeLessThan(0.15);
  expect(r.hoverPainted).toBeGreaterThan(r.cachedPainted); // red delete button drawn on top
  expect(r.roPainted).toBeLessThan(r.hoverPainted);
  expect(errors).toEqual([]);
});

test('wide multi-codepoint fallback emoji retain their complete painted bounds', async ({ page }) => {
  const errors = await open(page);
  const results = await page.evaluate(() => {
    const cache = window.FridgeItems.EmojiRenderCache;
    return ['🍎', '👨‍👩‍👧‍👦', '🧑🏿‍🤝‍🧑🏻'].flatMap(emoji => [1, 2].map(density => {
      const paint = cached => {
        const canvas = document.createElement('canvas');
        canvas.width = 1600; canvas.height = 800;
        const ctx = canvas.getContext('2d');
        ctx.setTransform(density, 0, 0, density, 800, 400);
        if (cached) { cache.clear(); if (!cache.draw(ctx, emoji, 78)) cache.drawDirect(ctx, emoji, 78); }
        else cache.drawDirect(ctx, emoji, 78);
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let left = canvas.width, right = 0, pixels = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 8) {
          const x = ((i - 3) / 4) % canvas.width;
          left = Math.min(left, x); right = Math.max(right, x); pixels++;
        }
        return { left, right, pixels };
      };
      return { emoji, density, direct: paint(false), cached: paint(true) };
    }));
  });
  for (const result of results) {
    expect(Math.abs(result.cached.left - result.direct.left), JSON.stringify(result)).toBeLessThanOrEqual(3);
    expect(Math.abs(result.cached.right - result.direct.right), JSON.stringify(result)).toBeLessThanOrEqual(3);
    expect(Math.abs(result.cached.pixels / result.direct.pixels - 1)).toBeLessThan(0.08);
  }
  expect(errors).toEqual([]);
});

test('real board renders emojis through the cache without page errors', async ({ page }) => {
  const errors = await open(page);
  await page.waitForFunction(() => window.openFridge.items.some(i => i.type === 'emoji'));
  await page.evaluate(() => window.FridgeItems.EmojiRenderCache.clear());
  await page.waitForTimeout(500);
  const s = await page.evaluate(() => window.FridgeItems.EmojiRenderCache.stats());
  expect(s.entries).toBeGreaterThan(0);
  expect(s.entries).toBeLessThanOrEqual(128);
  expect(errors).toEqual([]);
});
