const { normalizeBounds, validBounds, itemWithinBounds } = require('../src/fridge-bounds');
const MAX_ITEMS = 200;
const MAX_DATA_URL_CHARS = 1_500_000;
const MAX_NOTE_CHARS = 220;
const NOTE_MIN_WIDTH = 120;
const NOTE_MAX_WIDTH = 400;
const NOTE_MIN_HEIGHT = 100;
const NOTE_MAX_HEIGHT = 400;
const NOTE_DEFAULT_SIZE = 176;
const MAX_CAPTION_CHARS = 80;
const MAX_STROKES = 100;
const MAX_POINTS_PER_STROKE = 300;
const MAX_CHANGE_RECORDS = 1000;
const MAX_HISTORY_BYTES = 1024 * 1024;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_PERSISTED_BYTES = 8 * 1024 * 1024;

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function boardTooLarge() {
  return { ok: false, status: 413, code: 'BOARD_TOO_LARGE', error: 'Fridge exceeds the board storage budget.' };
}

function boundHistory(changes, maxHistoryBytes = MAX_HISTORY_BYTES) {
  let used = 2;
  let start = changes.length;
  while (start > 0 && changes.length - start < MAX_CHANGE_RECORDS) {
    const size = jsonBytes(changes[start - 1]) + (start < changes.length ? 1 : 0);
    if (used + size > maxHistoryBytes) break;
    used += size;
    start -= 1;
  }
  return changes.slice(start);
}

function checkBoardBudget(value, { maxStateBytes = MAX_STATE_BYTES } = {}) {
  const { changes, ...state } = value;
  return jsonBytes(state) > maxStateBytes ? boardTooLarge() : { ok: true };
}
const ITEM_ID_PATTERN = /^[a-z0-9_-]{8,80}$/i;
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{32}\.(?:png|jpg|gif|webp)$/;
const IMAGE_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i;

function getRevision(value) {
  return Number.isSafeInteger(value && value.revision) && value.revision >= 0 ? value.revision : 0;
}

function normalizeSavedBoard(value, id) {
  const savedAt = typeof value.savedAt === "string" ? value.savedAt : null;
  const updatedAt = typeof value.updatedAt === "string" ? value.updatedAt : savedAt;
  const items = Array.isArray(value.items)
    ? value.items.map((item, index) => ensureItemId(item, index)).filter(Boolean)
    : [];
  return {
    version: Number.isSafeInteger(value.version) ? value.version : 1,
    id,
    revision: getRevision(value),
    theme: typeof value.theme === "string" ? value.theme : "classic-white",
    title: typeof value.title === "string" ? value.title : id,
    editorMode: value.editorMode === "open" ? "open" : "pin",
    generation: typeof value.generation === "string" ? value.generation : null,
    ...(savedAt ? { savedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    bounds: normalizeBounds(value.bounds, items),
    items,
    changes: normalizeChanges(value.changes),
  };
}

function publicBoardState(value) {
  // Explicit allowlist: adding private metadata must never expose it publicly.
  return {
    version: value.version, id: value.id, revision: getRevision(value),
    title: value.title, editorMode: value.editorMode, generation: value.generation || null,
    theme: value.theme, savedAt: value.savedAt, updatedAt: value.updatedAt,
    bounds: normalizeBounds(value.bounds, value.items),
    items: (value.items || []).map((item, index) => validateItem(item, index)).filter((result) => result.ok).map((result) => result.value),
  };
}

function publicBoardChanges(value, sinceRevision) {
  const changes = normalizeChanges(value && value.changes);
  return changes.filter((change) => change.revision > sinceRevision).map((change) => ({
    ...change, ops: change.ops.map(publicBoardOp).filter(Boolean),
  }));
}

function publicBoardOp(op) {
  if (!op || typeof op !== "object") return null;
  if (op.type === "item.add") {
    const item = validateItem(op.item);
    return item.ok ? { type: "item.add", item: item.value } : null;
  }
  if (op.type === "board.setTheme") {
    const theme = validateTokenString(op.theme, 48);
    return theme ? { type: op.type, theme } : null;
  }
  const id = validateItemId(op.id);
  if (!id) return null;
  if (["item.delete", "item.bringToFront"].includes(op.type)) return { type: op.type, id };
  if (op.type === "item.setLocked" && typeof op.locked === "boolean") return { type: op.type, id, locked: op.locked };
  if (op.type === "item.update") return { type: op.type, id, patch: sanitizeItemPatch(op.patch) || {} };
  return null;
}

function validateBoardState(value, options = {}) {
  if (!value || typeof value !== "object" || !Array.isArray(value.items)) {
    return { ok: false, error: "Invalid fridge state." };
  }
  if (value.items.length > MAX_ITEMS) {
    return { ok: false, error: `Fridge can contain at most ${MAX_ITEMS} items.` };
  }

  const items = [];
  const itemIds = new Set();
  for (let index = 0; index < value.items.length; index += 1) {
    const result = validateItem(value.items[index], index);
    if (!result.ok) {
      return result;
    }
    if (itemIds.has(result.value.id)) return { ok: false, error: 'Item id already exists.' };
    itemIds.add(result.value.id);
    items.push(result.value);
  }

  if (Object.prototype.hasOwnProperty.call(value, 'bounds') && !validBounds(value.bounds)) {
    return { ok: false, error: 'Invalid fridge bounds.' };
  }
  const bounds = normalizeBounds(value.bounds, items);
  if (items.some(item => !itemWithinBounds(item, bounds))) return outOfBounds();
  const budget = checkBoardBudget({ theme: validateTokenString(value.theme, 48) || 'classic-white', bounds, items }, options);
  if (!budget.ok) return budget;
  return {
    ok: true,
    value: {
      theme: validateTokenString(value.theme, 48) || "classic-white",
      bounds,
      items,
    },
  };
}

function outOfBounds() {
  return { ok: false, status: 400, code: 'OUT_OF_BOUNDS', error: 'Item must fit inside the fridge surface.' };
}

function validateItem(item, index = 0) {
  if (!item || typeof item !== "object") {
    return { ok: false, error: "Invalid fridge item." };
  }

  const type = validateTokenString(item.type, 32);
  if (!["alphabet", "note", "polaroid", "emoji", "dryEraseBoard"].includes(type)) {
    return { ok: false, error: "Unsupported fridge item type." };
  }

  // Sticky notes are user-resizable, so they get tighter, per-axis bounds than other items.
  const isNote = type === "note";
  const base = {
    id: validateItemId(item.id) || makeLegacyItemId(item, index),
    locked: item.locked === true,
    type,
    x: finiteNumber(item.x, -100000, 100000, 0),
    y: finiteNumber(item.y, -100000, 100000, 0),
    width: isNote
      ? finiteNumber(item.width, NOTE_MIN_WIDTH, NOTE_MAX_WIDTH, NOTE_DEFAULT_SIZE)
      : finiteNumber(item.width, 24, 1000, 100),
    height: isNote
      ? finiteNumber(item.height, NOTE_MIN_HEIGHT, NOTE_MAX_HEIGHT, NOTE_DEFAULT_SIZE)
      : finiteNumber(item.height, 24, 1000, 100),
    rotation: finiteNumber(item.rotation, -Math.PI * 4, Math.PI * 4, 0),
  };

  if (type === "alphabet") {
    return {
      ok: true,
      value: {
        ...base,
        label: String(item.label || "A").slice(0, 1).toUpperCase(),
        magnetStyle: validateTokenString(item.magnetStyle, 32) || "classic",
        palette: validatePalette(item.palette),
        sizePreset: validateTokenString(item.sizePreset, 32) || "",
      },
    };
  }

  if (type === "note") {
    return {
      ok: true,
      value: {
        ...base,
        text: String(item.text || "").slice(0, MAX_NOTE_CHARS),
        ...(typeof item.link === "string" && /^https:\/\/(?:fridgeshare\.com|github\.com\/nacho-labs-llc\/fridgeshare)(?:[/?#][^\s]*)?$/.test(item.link) ? { link: item.link } : {}),
        color: validateColor(item.color) || "#ffe98a",
        paperStyle: validateTokenString(item.paperStyle, 48) || "yellow-sticky",
        sizePreset: validateTokenString(item.sizePreset, 32) || "",
      },
    };
  }

  if (type === "emoji") {
    return {
      ok: true,
      value: {
        ...base,
        emoji: String(item.emoji || "?").slice(0, 16),
      },
    };
  }

  if (type === "polaroid") {
    const src = validatePhotoSrc(item.src);
    if (!src.ok) {
      return src;
    }
    return {
      ok: true,
      value: {
        ...base,
        src: src.value,
        caption: String(item.caption || "").slice(0, MAX_CAPTION_CHARS),
        frameStyle: validateTokenString(item.frameStyle, 48) || "polaroid",
        framePaletteIndex: Math.round(finiteNumber(item.framePaletteIndex, 0, 20, 0)),
        sizePreset: validateTokenString(item.sizePreset, 32) || "",
      },
    };
  }

  return {
    ok: true,
    value: {
      ...base,
      strokes: validateStrokes(item.strokes),
    },
  };
}

function applyBoardOps(saved, input, { canManage = true, maxHistoryBytes = MAX_HISTORY_BYTES, maxStateBytes = MAX_STATE_BYTES } = {}) {
  if (!saved || typeof saved !== "object") {
    return { ok: false, error: "Saved board state is required." };
  }
  if (!input || typeof input !== "object" || !Array.isArray(input.ops)) {
    return { ok: false, error: "Patch operations are required." };
  }
  if (input.ops.length < 1 || input.ops.length > 100) {
    return { ok: false, error: "Patch must contain 1-100 operations." };
  }

  const baseRevision = Number.isSafeInteger(input.baseRevision) && input.baseRevision >= 0
    ? input.baseRevision
    : null;
  const opId = validateOpId(input.opId);
  if (!opId) {
    return { ok: false, error: "Valid opId is required." };
  }

  const retainedChanges = boundHistory(normalizeChanges(saved.changes), maxHistoryBytes);
  const existingChange = retainedChanges.find((change) => change.opId === opId);
  if (existingChange) {
    return {
      ok: true,
      value: { ...saved, changes: retainedChanges },
      change: existingChange,
      duplicate: true,
    };
  }

  const next = {
    ...saved,
    bounds: normalizeBounds(saved.bounds, saved.items),
    theme: validateTokenString(saved.theme, 48) || "classic-white",
    items: Array.isArray(saved.items) ? saved.items.map((item, index) => ensureItemId(item, index)).filter(Boolean) : [],
    changes: normalizeChanges(saved.changes),
  };
  const appliedOps = [];

  for (const op of input.ops) {
    if (!canManage && op && typeof op === "object") {
      let targetId = op.id;
      if (op.type === "item.add") {
        const normalized = validateItem(op.item);
        if (!normalized.ok) return normalized;
        targetId = normalized.value.id;
      }
      const target = next.items.find((item) => item.id === targetId);
      if (op.type === "board.setTheme" || op.type === "item.setLocked" ||
          (op.type === "item.add" && op.item && op.item.locked === true) ||
          (op.patch && Object.prototype.hasOwnProperty.call(op.patch, "locked")) ||
          (target && target.locked)) {
        return { ok: false, status: 403, code: target && target.locked ? "ITEM_LOCKED" : "FORBIDDEN", error: "Administrator permission required for locked items or board settings." };
      }
    }
    const result = applyBoardOp(next, op);
    if (!result.ok) {
      return result;
    }
    if (result.value) {
      appliedOps.push(result.value);
    }
    if (next.items.length > MAX_ITEMS) return { ok: false, error: `Fridge can contain at most ${MAX_ITEMS} items.` };
  }

  if (appliedOps.length < 1) {
    return { ok: false, error: "Patch did not contain applicable operations." };
  }

  const revision = getRevision(saved) + 1;
  const now = new Date().toISOString();
  const change = {
    revision,
    baseRevision,
    opId,
    clientId: validateTokenLike(input.clientId, 96),
    createdAt: now,
    ops: appliedOps,
  };

  next.revision = revision;
  next.savedAt = now;
  next.updatedAt = now;
  next.changes = boundHistory([...retainedChanges, change], maxHistoryBytes);
  const budget = checkBoardBudget(next, { maxStateBytes });
  if (!budget.ok) return budget;

  return { ok: true, value: next, change: next.changes.includes(change) ? change : null, duplicate: false };
}

function applyBoardOp(state, op) {
  if (!op || typeof op !== "object") {
    return { ok: false, error: "Invalid board operation." };
  }

  if (op.type === "board.setTheme") {
    const theme = validateTokenString(op.theme, 48);
    if (!theme) {
      return { ok: false, error: "Valid board theme is required." };
    }
    state.theme = theme;
    return { ok: true, value: { type: "board.setTheme", theme } };
  }

  if (op.type === "item.add") {
    const result = validateItem(op.item);
    if (!result.ok) {
      return result;
    }
    if (state.items.some((item) => item.id === result.value.id)) {
      return { ok: false, error: "Item id already exists." };
    }
    if (!itemWithinBounds(result.value, state.bounds)) return outOfBounds();
    state.items.push(result.value);
    return { ok: true, value: { type: "item.add", item: result.value } };
  }

  const id = validateItemId(op.id);
  if (!id) {
    return { ok: false, error: "Valid item id is required." };
  }

  const index = state.items.findIndex((item) => item.id === id);
  if (op.type === "item.setLocked") {
    if (typeof op.locked !== "boolean") return { ok: false, error: "locked must be a boolean." };
    if (index < 0) return { ok: false, error: "Item not found." };
    state.items[index] = { ...state.items[index], locked: op.locked };
    return { ok: true, value: { type: "item.setLocked", id, locked: op.locked } };
  }
  if (op.type === "item.delete") {
    if (index >= 0) {
      state.items.splice(index, 1);
    }
    return { ok: true, value: { type: "item.delete", id } };
  }

  if (op.type === "item.update") {
    if (index < 0) {
      return { ok: true, value: null };
    }
    const patch = sanitizeItemPatch(op.patch);
    if (!patch || Object.keys(patch).length === 0) {
      return { ok: false, error: "Item update patch is empty." };
    }
    const result = validateItem({ ...state.items[index], ...patch, id });
    if (!result.ok) {
      return result;
    }
    if (["x", "y", "width", "height", "rotation"].some(key => key in patch) && !itemWithinBounds(result.value, state.bounds)) return outOfBounds();
    state.items[index] = result.value;
    // Replay exactly the validated values; never retain ignored or raw input.
    const canonicalPatch = {};
    for (const key of Object.keys(patch)) {
      if (Object.prototype.hasOwnProperty.call(result.value, key)) canonicalPatch[key] = result.value[key];
    }
    if (!Object.keys(canonicalPatch).length) return { ok: true, value: null };
    return { ok: true, value: { type: "item.update", id, patch: canonicalPatch } };
  }

  if (op.type === "item.bringToFront") {
    if (index >= 0) {
      const [item] = state.items.splice(index, 1);
      state.items.push(item);
    }
    return { ok: true, value: { type: "item.bringToFront", id } };
  }

  return { ok: false, error: "Unsupported board operation." };
}

function sanitizeItemPatch(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const allowed = new Set([
    "x", "y", "width", "height", "rotation",
    "label", "magnetStyle", "palette", "sizePreset",
    "text", "color", "paperStyle",
    "emoji",
    "src", "caption", "frameStyle", "framePaletteIndex",
    "strokes",
  ]);
  const patch = {};
  for (const [key, item] of Object.entries(value)) {
    if (allowed.has(key)) {
      patch[key] = item;
    }
  }
  return patch;
}

function normalizeChanges(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  let changes = [];
  for (const change of value.slice(-MAX_CHANGE_RECORDS)) {
    // Untrusted legacy history cannot be replayed faithfully after truncation.
    // Drop its prefix instead; the feed's revision gap requires a snapshot.
    if (!change || !Number.isSafeInteger(change.revision) || !Array.isArray(change.ops) || !validateOpId(change.opId) ||
        change.ops.some(op => !publicBoardOp(op) || (op.type === 'item.update' && !isCanonicalPatch(op.patch)))) {
      changes = [];
      continue;
    }
    if (changes.length && changes.at(-1).revision !== change.revision - 1) changes = [];
    changes.push({
      revision: change.revision,
      baseRevision: Number.isSafeInteger(change.baseRevision) ? change.baseRevision : null,
      opId: change.opId,
      clientId: validateTokenLike(change.clientId, 96),
      createdAt: typeof change.createdAt === "string" ? change.createdAt.slice(0, 80) : "",
      ops: change.ops.map(publicBoardOp),
    });
  }
  return boundHistory(changes);
}

function isCanonicalPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
  return ['note', 'alphabet', 'emoji', 'polaroid', 'dryEraseBoard'].some(type => {
    const result = validateItem({ type, src: '/api/demo-assets/cat.jpg', ...patch });
    return result.ok && Object.keys(patch).every(key => Object.prototype.hasOwnProperty.call(sanitizeItemPatch(patch), key) &&
      Object.prototype.hasOwnProperty.call(result.value, key) && JSON.stringify(patch[key]) === JSON.stringify(result.value[key]));
  });
}

function ensureItemId(item, index = 0) {
  if (!item || typeof item !== "object") {
    return null;
  }
  return {
    ...item,
    id: validateItemId(item.id) || makeLegacyItemId(item, index),
  };
}

function makeLegacyItemId(item, index) {
  const type = validateTokenString(item && item.type, 32) || "item";
  return `legacy-${index}-${type}`;
}

function validateItemId(value) {
  return typeof value === "string" && ITEM_ID_PATTERN.test(value) ? value : "";
}

function validateOpId(value) {
  return validateTokenLike(value, 128);
}

function validateTokenLike(value, maxLength) {
  return typeof value === "string" && /^[a-z0-9:._-]+$/i.test(value) && value.length <= maxLength ? value : "";
}

function validatePhotoSrc(value) {
  if (typeof value !== "string") {
    return { ok: false, error: "Photo items must use supported image data URLs or local asset URLs." };
  }
  if (IMAGE_DATA_URL_PATTERN.test(value)) {
    if (value.length > MAX_DATA_URL_CHARS) {
      return { ok: false, error: "Photo data is too large." };
    }
    return { ok: true, value };
  }
  if (/^\/api\/demo-assets\/(?:cat|dog)\.jpg$/.test(value)) {
    return { ok: true, value };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith("//")) {
    return { ok: false, error: "Photo asset URLs must be local paths." };
  }

  const match = value.match(/^\/api\/assets\/([^/?#]+)$/);
  if (!match || !ASSET_ID_PATTERN.test(match[1])) {
    return { ok: false, error: "Photo asset URLs must match /api/assets/<assetId>." };
  }
  return { ok: true, value };
}

function finiteNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, number));
}

function validateTokenString(value, maxLength) {
  return typeof value === "string" && /^[a-z0-9-]+$/i.test(value) && value.length <= maxLength ? value : "";
}

function validateColor(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : "";
}

function validatePalette(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const palette = {};
  for (const key of ["light", "base", "dark", "letter"]) {
    const color = validateColor(value[key]);
    if (color) {
      palette[key] = color;
    }
  }
  return palette.base ? palette : null;
}

function validateStrokes(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.slice(0, MAX_STROKES).map((stroke) => ({
    color: validateColor(stroke && stroke.color) || "#1f2522",
    size: finiteNumber(stroke && stroke.size, 1, 16, 4),
    points: Array.isArray(stroke && stroke.points)
      ? stroke.points.slice(0, MAX_POINTS_PER_STROKE).map((point) => ({
          x: finiteNumber(point && point.x, -1000, 1000, 0),
          y: finiteNumber(point && point.y, -1000, 1000, 0),
        }))
      : [],
  }));
}

module.exports = {
  applyBoardOps,
  getRevision,
  ITEM_ID_PATTERN,
  MAX_CHANGE_RECORDS,
  MAX_HISTORY_BYTES,
  MAX_STATE_BYTES,
  MAX_PERSISTED_BYTES,
  jsonBytes,
  boardTooLarge,
  boundHistory,
  checkBoardBudget,
  normalizeSavedBoard,
  normalizeSavedFridge: normalizeSavedBoard,
  publicBoardState,
  publicBoardChanges,
  publicFridgeState: publicBoardState,
  validateBoardState,
  validateFridgeState: validateBoardState,
};
