const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../src/fridge-items.js"), "utf8");

function makeCtx(log, density = 2, owner = "main") {
  return {
    density, owner, shadowBlur: 0, shadowOffsetY: 0,
    save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, setTransform() {},
    getTransform() { return { a: this.density, b: 0, c: 0, d: this.density }; },
    measureText() {
      const size = Number.parseFloat(this.font) || 62;
      return { actualBoundingBoxLeft: size / 2, actualBoundingBoxRight: size / 2,
        actualBoundingBoxAscent: size / 2, actualBoundingBoxDescent: size / 2 };
    },
    fillText(...args) { log.push({ op: "fillText", args, shadowBlur: this.shadowBlur, canvas: this.owner }); },
    drawImage(...args) { log.push({ op: "drawImage", args }); },
    beginPath() {}, arc() {}, fill() {}, fillRect() {}, clearRect() {},
  };
}

function createEnv({ canvasApi = true, fonts, extra = {} } = {}) {
  const log = [];
  const created = [];
  const document = canvasApi ? {
    fonts,
    createElement(tag) {
      assert.equal(tag, "canvas");
      const c = { width: 0, height: 0, getContext() { return makeCtx(log, 1, "sprite"); } };
      created.push(c);
      return c;
    },
  } : { fonts };
  const context = { window: {}, document, crypto: { getRandomValues: (a) => a }, Image: class {}, ...extra };
  vm.createContext(context);
  vm.runInContext(source, context);
  return { api: context.window.FridgeItems, log, created, context };
}
const fills = (log, owner) => log.filter((e) => e.op === "fillText" && e.args[0] !== "x" && (!owner || e.canvas === owner));
const draws = (log) => log.filter((e) => e.op === "drawImage");
const make = (api, o = {}) => new api.EmojiSticker({ x: 0, y: 0, width: 80, height: 80, emoji: "🍎", ...o });

test("repeated static draws rasterize once then blit the sprite", () => {
  const { api, log, created } = createEnv();
  const item = make(api);
  const ctx = makeCtx(log);
  for (let i = 0; i < 20; i++) { item.x += i; item.rotation += 0.01; item.draw(ctx); }
  assert.equal(fills(log).length, 1, "glyph rasterized once");
  assert.equal(fills(log, "main").length, 0, "no fillText on main canvas");
  assert.equal(draws(log).length, 20);
  assert.equal(created.length, 1);
});

test("emoji, size and density changes invalidate; bounce does not churn", () => {
  const { api, log } = createEnv();
  const item = make(api);
  const ctx = makeCtx(log);
  item.draw(ctx); item.draw(ctx);
  assert.equal(fills(log).length, 1);
  item.emoji = "🍌"; item.draw(ctx);
  assert.equal(fills(log).length, 2);
  item.width = item.height = 120; item.draw(ctx);
  assert.equal(fills(log).length, 3);
  ctx.density = 4; item.draw(ctx);
  assert.equal(fills(log).length, 4);
  ctx.density = 2; item.scale = 1; item.draw(ctx);
  const base = fills(log).length;
  for (const s of [1, 1.01, 1.02, 1.035, 1.02, 1]) { item.scale = s; ctx.density = 2 * s; item.draw(ctx); }
  assert.ok(fills(log).length - base <= 1, "bounce causes at most one extra raster");
});

test("sprite is never upscaled beyond its raster density", () => {
  const { api, log, created } = createEnv();
  const item = make(api);
  item.draw(makeCtx(log, 2.3));
  const d = draws(log)[0].args;
  assert.equal(d.length, 5);
  // sprite pixels per local unit >= effective density
  assert.ok(created[0].width / d[3] >= 2.3 - 1e-9);
});

test("cache is bounded by entries and total pixels", () => {
  const { api, log } = createEnv();
  const cache = api.EmojiRenderCache;
  const ctx = makeCtx(log);
  const item = make(api);
  for (let i = 0; i < cache.limits.maxEntries * 3; i++) { item.emoji = "e" + i; item.draw(ctx); }
  assert.ok(cache.stats().entries <= cache.limits.maxEntries);
  assert.ok(cache.stats().pixels <= cache.limits.maxPixels);
  cache.clear();
  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.stats().pixels, 0);
  for (let i = 0; i < 60; i++) { item.width = item.height = 200 + i * 8; item.emoji = "big" + i; item.draw(ctx); }
  assert.ok(cache.stats().pixels <= cache.limits.maxPixels);
  assert.ok(cache.stats().entries >= 1);
});

test("oversized sprites fall back to direct shadowed draw", () => {
  const { api, log, created } = createEnv();
  const item = make(api, { width: 4000, height: 4000 });
  item.draw(makeCtx(log));
  assert.equal(created.length, 0);
  const f = fills(log, "main");
  assert.equal(f.length, 1);
  assert.equal(f[0].shadowBlur, 8);
  assert.equal(api.EmojiRenderCache.stats().entries, 0);
});

test("falls back when canvas APIs are unavailable", () => {
  for (const env of [createEnv({ canvasApi: false }), createEnv({ extra: { document: undefined } })]) {
    const item = make(env.api);
    item.draw(makeCtx(env.log));
    item.draw(makeCtx(env.log));
    assert.equal(fills(env.log, "main").length, 2);
  }
  const env = createEnv();
  const ctx = makeCtx(env.log);
  delete ctx.getTransform;
  make(env.api).draw(ctx);
  assert.equal(fills(env.log, "main").length, 1);
});

test("sprite context failure falls back and does not throw", () => {
  const env = createEnv();
  env.context.document.createElement = () => ({ width: 0, height: 0, getContext: () => null });
  make(env.api).draw(makeCtx(env.log));
  assert.equal(fills(env.log, "main").length, 1);
});

test("font loading invalidates cache and loading state is uncached", () => {
  const listeners = {};
  const fonts = { status: "loaded", addEventListener(n, f) { listeners[n] = f; } };
  const { api, log } = createEnv({ fonts });
  const item = make(api);
  const ctx = makeCtx(log);
  item.draw(ctx);
  assert.equal(api.EmojiRenderCache.stats().entries, 1);
  assert.equal(typeof listeners.loadingdone, "function");
  listeners.loadingdone();
  assert.equal(api.EmojiRenderCache.stats().entries, 0);
  item.draw(ctx);
  assert.equal(fills(log).length, 2);
  fonts.status = "loading";
  api.EmojiRenderCache.clear();
  item.draw(ctx);
  assert.equal(api.EmojiRenderCache.stats().entries, 0);
  assert.equal(fills(log, "main").length, 1);
});

test("delete control still draws on hover and not when readOnly", () => {
  const { api, log } = createEnv();
  const item = make(api);
  const ctx = makeCtx(log);
  const xs = () => log.filter((e) => e.op === "fillText" && e.args[0] === "x").length;
  item.isHovered = true; item.draw(ctx);
  assert.equal(xs(), 1);
  item.readOnly = true; item.draw(ctx);
  assert.equal(xs(), 1);
});
