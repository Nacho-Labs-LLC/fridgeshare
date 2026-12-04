const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { FileImageStore } = require('../apps/selfhost/file-image-store');
async function fixture(work) {
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fridge-image-hardening-'));
  try { await work(uploadDir); } finally { await fs.rm(uploadDir, { recursive: true, force: true }); }
}
test('decoded images enforce byte and pixel budgets and strip metadata with orientation', () => fixture(async (uploadDir) => {
  const input = await sharp(await image('jpeg')).withMetadata({ orientation: 6 }).toBuffer();
  const store = new FileImageStore({ uploadDir, maxPixels: 6, maxInputBytes: 4096, maxOutputBytes: 4096 });
  const saved = await store.write({ buffer: input, contentType: 'image/jpeg' });
  assert.equal(saved.ok, true);
  const metadata = await sharp((await store.read(saved.assetId)).buffer).metadata();
  assert.equal(metadata.width, 3); assert.equal(metadata.height, 2);
  assert.equal(metadata.exif, undefined); assert.equal(metadata.icc, undefined);
  for (const options of [{ maxPixels: 5 }, { maxInputBytes: input.length - 1 }, { maxOutputBytes: 1 }]) {
    const limited = new FileImageStore({ uploadDir, ...options });
    const result = await limited.write({ buffer: input, contentType: 'image/jpeg' });
    assert.equal(result.status, 413);
  }
  assert.equal((await fs.readdir(uploadDir)).length, 1);
}));
test('persistent quotas include orphan files, serialize parallel writes, survive restart and reconcile reset', () => fixture(async (uploadDir) => {
  const buffer = await image();
  const store = new FileImageStore({ uploadDir, maxFiles: 2, maxBytes: 10000 });
  const results = await Promise.all(Array.from({ length: 6 }, () => store.write({ buffer, contentType: 'image/png' })));
  assert.equal(results.filter((r) => r.ok).length, 2);
  assert.equal(results.filter((r) => r.status === 413).length, 4);
  const before = await fs.readdir(uploadDir);
  const restarted = new FileImageStore({ uploadDir, maxFiles: 2 });
  assert.equal((await restarted.write({ buffer, contentType: 'image/png' })).status, 413);
  assert.deepEqual(await fs.readdir(uploadDir), before);
  await fs.rm(uploadDir, { recursive: true });
  assert.equal((await restarted.write({ buffer, contentType: 'image/png' })).ok, true);
  const bytesLimited = new FileImageStore({ uploadDir, maxBytes: 1 });
  assert.equal((await bytesLimited.write({ buffer, contentType: 'image/png' })).status, 413);
  assert.equal((await fs.readdir(uploadDir)).length, 1);
}));
test('PNG JPEG WebP and static GIF decode while animated input and MIME spoofs are rejected', () => fixture(async (uploadDir) => {
  const store = new FileImageStore({ uploadDir });
  for (const format of ['png', 'jpeg', 'webp', 'gif']) {
    const result = await store.write({ buffer: await image(format), contentType: `image/${format}` });
    assert.equal(result.ok, true, format);
    assert.equal((await sharp((await store.read(result.assetId)).buffer).metadata()).format, format);
  }
  const raw = Buffer.concat([Buffer.alloc(12, 0), Buffer.alloc(12, 255)]);
  const animated = await sharp(raw, { raw: { width: 2, height: 4, channels: 3, pageHeight: 2 } }).gif().toBuffer();
  assert.equal((await sharp(animated).metadata()).pages, 2);
  assert.equal((await store.write({ buffer: animated, contentType: 'image/gif' })).status, 413);
  const spoof = Buffer.concat([Buffer.from([137,80,78,71]), await image('jpeg')]);
  assert.equal((await store.write({ buffer: spoof, contentType: 'image/png' })).status, 415);
  assert.equal((await fs.readdir(uploadDir)).length, 4);
}));
const image = (format = 'png', width = 2, height = 3) => sharp({ create: { width, height, channels: 3, background: '#f91' } })[format]().toBuffer();
test('decode rejects signature-only and truncated images without creating files', () => fixture(async (uploadDir) => {
  const store = new FileImageStore({ uploadDir });
  for (const buffer of [Buffer.from([137,80,78,71]), (await image()).subarray(0, 40)]) {
    const result = await store.write({ buffer, contentType: 'image/png' });
    assert.equal(result.ok, false); assert.equal(result.status, 415);
  }
  for (const format of ['png', 'jpeg', 'webp', 'gif']) {
    const complete = await image(format);
    for (const missing of [1, 8, 12]) {
      const result = await store.write({ buffer: complete.subarray(0, complete.length - missing), contentType: `image/${format}` });
      assert.equal(result.status, 415, `${format} missing ${missing}`);
    }
  }
  assert.deepEqual(await fs.readdir(uploadDir), []);
}));
