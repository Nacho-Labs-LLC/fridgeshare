const crypto = require("crypto");
const fsp = require("fs/promises");
const path = require("path");
const { normalizeSavedBoard, boundHistory, checkBoardBudget, boardTooLarge, MAX_HISTORY_BYTES, MAX_STATE_BYTES, MAX_PERSISTED_BYTES } = require("../../core/board-state");

const BOARD_ID_PATTERN = /^[a-z0-9-]{4,64}$/;

class FileBoardStore {
  constructor({ dataDir, maxCacheEntries = 64, maxHistoryBytes = MAX_HISTORY_BYTES, maxStateBytes = MAX_STATE_BYTES, maxPersistedBytes = MAX_PERSISTED_BYTES }) {
    this.dataDir = dataDir;
    this.cache = new Map();
    this.boardLocks = new Map();
    this.maxCacheEntries = maxCacheEntries;
    this.maxHistoryBytes = maxHistoryBytes;
    this.maxStateBytes = maxStateBytes;
    this.maxPersistedBytes = maxPersistedBytes;
  }

  cacheBoard(id, value) {
    this.cache.delete(id);
    this.cache.set(id, value);
    while (this.cache.size > this.maxCacheEntries) this.cache.delete(this.cache.keys().next().value);
  }

  boardPath(id) {
    if (!BOARD_ID_PATTERN.test(id)) {
      return null;
    }
    return path.join(this.dataDir, `${id}.json`);
  }

  async list() {
    let entries = [];
    try {
      entries = await fsp.readdir(this.dataDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") {
        return [];
      }
      throw error;
    }

    const readPromises = [];
    const cachedResults = [];

    for (const entry of entries) {
      if (!entry.isFile() || path.extname(entry.name) !== ".json") {
        continue;
      }

      const id = path.basename(entry.name, ".json");
      if (!BOARD_ID_PATTERN.test(id)) {
        continue;
      }

      if (this.cache.has(id)) {
        cachedResults.push(this.cache.get(id));
      } else {
        readPromises.push(this.read(id));
      }
    }

    const results = await Promise.all(readPromises);
    const validResults = results.filter((r) => r.ok).map((r) => r.value);

    return [...cachedResults, ...validResults];
  }

  async withBoardLock(id, operation) {
    const previous = this.boardLocks.get(id) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    this.boardLocks.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.boardLocks.get(id) === pending) this.boardLocks.delete(id);
    }
  }

  async read(id, options = {}) {
    return this.withBoardLock(id, () => this.#read(id, options));
  }

  // Read and normalize only after acquiring the same lock used by mutations.
  // Internal calls already hold it, so they must not enqueue another operation.
  async #read(id, { migrate = true } = {}) {
    const filePath = this.boardPath(id);
    if (!filePath) {
      return { ok: false, status: 400, error: "Invalid fridge id." };
    }

    if (this.cache.has(id)) {
      return { ok: true, value: this.cache.get(id) };
    }

    try {
      const handle = await fsp.open(filePath, 'r');
      let raw;
      try {
        if ((await handle.stat()).size > this.maxPersistedBytes) return boardTooLarge();
        // Bound reads even if a file grows between stat and read.
        const chunks = [];
        let total = 0;
        while (true) {
          const chunk = Buffer.alloc(Math.min(65536, this.maxPersistedBytes + 1 - total));
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
          if (!bytesRead) break;
          total += bytesRead;
          if (total > this.maxPersistedBytes) return boardTooLarge();
          chunks.push(chunk.subarray(0, bytesRead));
        }
        raw = Buffer.concat(chunks).toString('utf8');
      } finally { await handle.close(); }
      const parsed = JSON.parse(raw);
      const value = normalizeSavedBoard(parsed, id);
      const budget = checkBoardBudget({ ...parsed, bounds: value.bounds }, this);
      if (!budget.ok) return budget;
      value.changes = boundHistory(value.changes, this.maxHistoryBytes);
      // Commit migration before caching: later deletion or movement must not rederive it.
      if (migrate && (JSON.stringify(parsed.bounds) !== JSON.stringify(value.bounds) || JSON.stringify(parsed.changes) !== JSON.stringify(value.changes))) {
        return await this.#write(id, { ...parsed, bounds: value.bounds, changes: value.changes });
      }
      if (migrate) this.cacheBoard(id, value);
      return { ok: true, value };
    } catch (error) {
      if (error.code === "ENOENT") {
        return { ok: false, status: 404, error: "Fridge not found." };
      }
      throw error;
    }
  }

  async readOptional(id) {
    const result = await this.read(id);
    if (result.ok) {
      return result.value;
    }
    if (result.status === 404) {
      return null;
    }
    const error = new Error(result.error);
    error.statusCode = result.status;
    error.code = result.code;
    throw error;
  }

  async write(id, payload) {
    return this.withBoardLock(id, () => this.#write(id, payload));
  }

  async #write(id, payload) {
    const filePath = this.boardPath(id);
    if (!filePath) {
      return { ok: false, status: 400, error: "Invalid fridge id." };
    }

    if (!Object.prototype.hasOwnProperty.call(payload, 'bounds')) {
      // A failed replacement must not migrate/cache the previous file as a side effect.
      const existing = await this.#read(id, { migrate: false });
      if (!existing.ok && existing.status !== 404) return existing;
      if (existing.ok) payload = { ...payload, bounds: existing.value.bounds };
    }
    const value = normalizeSavedBoard(payload, id);
    const budget = checkBoardBudget({ ...payload, bounds: value.bounds }, this);
    if (!budget.ok) return budget;
    value.changes = boundHistory(value.changes, this.maxHistoryBytes);
    const persisted = { ...payload, bounds: value.bounds, changes: value.changes };
    let serialized = JSON.stringify(persisted, null, 2);
    // Pretty JSON expands strokes substantially: disk bytes are a separate cap.
    if (Buffer.byteLength(serialized, 'utf8') > this.maxPersistedBytes && persisted.changes.length) {
      const changes = persisted.changes;
      let low = 0;
      let high = changes.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const candidate = JSON.stringify({ ...persisted, changes: changes.slice(middle) }, null, 2);
        if (Buffer.byteLength(candidate, 'utf8') > this.maxPersistedBytes) low = middle + 1;
        else high = middle;
      }
      persisted.changes = changes.slice(low);
      serialized = JSON.stringify(persisted, null, 2);
    }
    if (Buffer.byteLength(serialized, 'utf8') > this.maxPersistedBytes) return boardTooLarge();
    value.changes = persisted.changes;
    await fsp.mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(tmpPath, serialized);
      await fsp.rename(tmpPath, filePath);
    } finally { await fsp.rm(tmpPath, { force: true }); }
    this.cacheBoard(id, value);
    return { ok: true, value };
  }

  async delete(id) {
    return this.withBoardLock(id, () => this.#delete(id));
  }

  async #delete(id) {
    const filePath = this.boardPath(id);
    if (!filePath) {
      return { ok: false, status: 400, error: "Invalid fridge id." };
    }

    try {
      await fsp.unlink(filePath);
      this.cache.delete(id);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    return { ok: true };
  }
}

module.exports = {
  BOARD_ID_PATTERN,
  FileBoardStore,
};
