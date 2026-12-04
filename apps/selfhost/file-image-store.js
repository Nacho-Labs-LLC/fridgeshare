const crypto = require("crypto");
const fsp = require("fs/promises");
const path = require("path");
const sharp = require('sharp');
// Bound native worker/cache memory; writes (including decoding) are serialized below.
sharp.concurrency(1);
sharp.cache(false);
const directoryQueues = new Map();

const IMAGE_TYPES = new Map([
  ["image/png", { extension: ".png" }],
  ["image/jpeg", { extension: ".jpg" }],
  ["image/gif", { extension: ".gif" }],
  ["image/webp", { extension: ".webp" }],
]);
const EXTENSION_TYPES = new Map(Array.from(IMAGE_TYPES, ([contentType, { extension }]) => [extension, contentType]));
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{32}\.(?:png|jpg|gif|webp)$/;

class FileImageStore {
  constructor({ uploadDir, maxInputBytes = 4194304, maxOutputBytes = 4194304, maxPixels = 16000000, maxFrames = 1, maxBytes = 1073741824, maxFiles = 4096 }) {
    this.uploadDir = uploadDir;
    Object.assign(this, { maxInputBytes, maxOutputBytes, maxPixels, maxFrames, maxBytes, maxFiles });
    for (const value of [maxInputBytes, maxOutputBytes, maxPixels, maxFrames, maxBytes, maxFiles]) {
      if (!Number.isSafeInteger(value) || value <= 0 || value > 1073741824) throw new Error('Invalid image resource limit.');
    }
  }

  write(input) {
    const key = path.resolve(this.uploadDir);
    const pending = (directoryQueues.get(key) || Promise.resolve()).then(() => this.writeImage(input));
    const tail = pending.catch(() => {});
    directoryQueues.set(key, tail);
    tail.finally(() => { if (directoryQueues.get(key) === tail) directoryQueues.delete(key); });
    return pending;
  }

  async writeImage({ buffer, contentType }) {
    if (!Buffer.isBuffer(buffer)) {
      return { ok: false, status: 400, error: "Image buffer is required." };
    }

    const type = normalizeContentType(contentType);
    const policy = IMAGE_TYPES.get(type);
    if (!policy) {
      return { ok: false, status: 415, error: "Unsupported image content type." };
    }
    if (!hasImageSignature(buffer, type)) {
      return { ok: false, status: 415, error: "Image bytes do not match the content type." };
    }

    if (buffer.length > this.maxInputBytes) return { ok: false, status: 413, error: 'Image input is too large.' };
    // Decoders tolerate missing end markers (notably PNG IEND). Require a complete container too.
    const complete = type === 'image/png'
      ? buffer.length >= 20 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && buffer.subarray(-12).equals(Buffer.from([0,0,0,0,73,69,78,68,174,66,96,130]))
      : type === 'image/jpeg' ? buffer.length >= 4 && buffer.readUInt16BE(buffer.length - 2) === 0xffd9
        : type === 'image/webp' ? buffer.length >= 12 && buffer.readUInt32LE(4) + 8 === buffer.length
          : buffer.length >= 7 && buffer[buffer.length - 1] === 0x3b;
    if (!complete) return { ok: false, status: 415, error: 'Invalid or incomplete image.' };
    try {
      const pipeline = sharp(buffer, { failOn: 'warning', limitInputPixels: this.maxPixels });
      const metadata = await pipeline.metadata();
      const format = type.slice(6) === 'jpeg' ? 'jpeg' : type.slice(6);
      if (metadata.format !== format) return { ok: false, status: 415, error: 'Image bytes do not match the content type.' };
      if ((metadata.pages || 1) > this.maxFrames || metadata.width * metadata.height > this.maxPixels) {
        return { ok: false, status: 413, error: 'Image dimensions or frame count exceed the limit.' };
      }
      // A single decoded frame only; animation is rejected by default. No source metadata is retained.
      buffer = await pipeline.rotate().toBuffer();
    } catch (error) {
      if (/pixel limit/i.test(error.message)) return { ok: false, status: 413, error: 'Image dimensions exceed the limit.' };
      return { ok: false, status: 415, error: 'Invalid or incomplete image.' };
    }
    if (buffer.length > this.maxOutputBytes) return { ok: false, status: 413, error: 'Image output is too large.' };
    const assetId = `${crypto.randomBytes(24).toString("base64url")}${policy.extension}`;
    const filePath = this.assetPath(assetId);
    if (!filePath) {
      return { ok: false, status: 400, error: "Invalid asset id." };
    }

    await fsp.mkdir(this.uploadDir, { recursive: true });
    // Rescan on every write: includes unreferenced assets and reconciles resets/restarts.
    let bytes = 0; let files = 0;
    for (const name of await fsp.readdir(this.uploadDir)) {
      const stat = await fsp.lstat(path.join(this.uploadDir, name));
      if (stat.isFile() || stat.isSymbolicLink()) { bytes += stat.size; files++; }
    }
    if (files >= this.maxFiles || bytes + buffer.length > this.maxBytes) {
      return { ok: false, status: 413, error: 'Upload storage quota exceeded.' };
    }
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(tmpPath, buffer, { flag: 'wx', mode: 0o600 });
      await fsp.rename(tmpPath, filePath);
    } finally { await fsp.rm(tmpPath, { force: true }); }

    return {
      ok: true,
      assetId,
      contentType: type,
      byteSize: buffer.length,
      publicPath: `/uploads/${assetId}`,
    };
  }

  async read(assetId) {
    const filePath = this.assetPath(assetId);
    if (!filePath) {
      return { ok: false, status: 400, error: "Invalid asset id." };
    }

    try {
      const buffer = await fsp.readFile(filePath);
      return {
        ok: true,
        buffer,
        contentType: contentTypeFromAssetId(assetId),
        byteSize: buffer.length,
      };
    } catch (error) {
      if (error.code === "ENOENT") {
        return { ok: false, status: 404, error: "Image asset not found." };
      }
      throw error;
    }
  }

  async delete(assetId) {
    const filePath = this.assetPath(assetId);
    if (!filePath) {
      return { ok: false, status: 400, error: "Invalid asset id." };
    }

    try {
      await fsp.unlink(filePath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    return { ok: true };
  }

  assetPath(assetId) {
    if (!isValidAssetId(assetId)) {
      return null;
    }

    const root = path.resolve(this.uploadDir);
    const resolved = path.resolve(root, assetId);
    const relative = path.relative(root, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return null;
    }
    return resolved;
  }
}

function normalizeContentType(value) {
  return String(value || "").split(";")[0].trim().toLowerCase();
}

function isValidAssetId(value) {
  return typeof value === "string" && ASSET_ID_PATTERN.test(value);
}

function contentTypeFromAssetId(assetId) {
  return EXTENSION_TYPES.get(path.extname(assetId).toLowerCase()) || "application/octet-stream";
}

function hasImageSignature(buffer, contentType) {
  if (contentType === "image/png") {
    return buffer.length >= 4
      && buffer[0] === 0x89
      && buffer[1] === 0x50
      && buffer[2] === 0x4e
      && buffer[3] === 0x47;
  }
  if (contentType === "image/jpeg") {
    return buffer.length >= 3
      && buffer[0] === 0xff
      && buffer[1] === 0xd8
      && buffer[2] === 0xff;
  }
  if (contentType === "image/gif") {
    return buffer.length >= 6 && (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a");
  }
  if (contentType === "image/webp") {
    return buffer.length >= 12
      && buffer.subarray(0, 4).toString("ascii") === "RIFF"
      && buffer.subarray(8, 12).toString("ascii") === "WEBP";
  }
  return false;
}

module.exports = {
  ASSET_ID_PATTERN,
  FileImageStore,
  IMAGE_TYPES,
  hasImageSignature,
  isValidAssetId,
};
