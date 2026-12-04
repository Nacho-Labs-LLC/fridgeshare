const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const logger = require('pino')();
const { applyBoardOps, getRevision, publicBoardChanges, publicBoardState, validateBoardState } = require('../../core/board-state');
const { BoardDirectoryStore, BOARD_SLUG_PATTERN } = require('./board-directory-store');
const { FileBoardStore, BOARD_ID_PATTERN } = require('./file-board-store');
const { FileImageStore, isValidAssetId } = require('./file-image-store');
const { PinAuth, validPin, safeCompare } = require('./pin-auth');
const { createLegacyPinUpgrade } = require('./legacy-pin-upgrade');
const { createDemoSeed } = require('./demo-seed');

const ROOT = path.resolve(__dirname, '../..');
const DEMO = process.env.FRIDGE_DEMO === '1';
function demoAnalyticsConfig() {
  // Ordinary installations never parse, expose or permit analytics, even if set.
  if (!DEMO) return null;
  const siteId = process.env.FRIDGE_ANALYTICS_SITE_ID || '';
  const origin = process.env.FRIDGE_ANALYTICS_ORIGIN || '';
  if (!siteId && !origin) return null;
  const invalid = () => { throw new Error('Invalid demo analytics configuration. Supply a positive site ID and an HTTPS origin only.'); };
  if (!/^[1-9][0-9]*$/.test(siteId) || !Number.isSafeInteger(Number(siteId)) || /[\s\\]/.test(origin)) invalid();
  let url;
  try { url = new URL(origin); } catch { invalid(); }
  // Equality rejects normalized paths, credentials, empty query/hash delimiters,
  // trailing slashes and other URL-parser repairs rather than accepting them.
  const safeHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$|^\[[0-9a-f:]+\]$/;
  if (url.protocol !== 'https:' || url.username || url.password || origin !== url.origin || !safeHost.test(url.hostname) || url.hostname.length > 253) invalid();
  return Object.freeze({ origin, siteId });
}
const DEMO_ANALYTICS = demoAnalyticsConfig();
const DEMO_ROOT = process.env.FRIDGE_DEMO_DATA_DIR;
if (DEMO && (!DEMO_ROOT || !path.isAbsolute(DEMO_ROOT))) throw new Error('Demo requires an explicit absolute FRIDGE_DEMO_DATA_DIR.');
function pathsOverlap(a, b) {
  const first = path.resolve(a); const second = path.resolve(b);
  return first === second || first.startsWith(second + path.sep) || second.startsWith(first + path.sep);
}
if (DEMO) {
  const productionPaths = [path.join(ROOT, 'server/data'), process.env.FRIDGE_DATA_DIR, process.env.FRIDGE_UPLOAD_DIR, process.env.BOARD_DIRECTORY_PATH].filter(Boolean);
  if (path.resolve(DEMO_ROOT) === path.parse(DEMO_ROOT).root || productionPaths.some((target) => pathsOverlap(DEMO_ROOT, target)) || ROOT.startsWith(path.resolve(DEMO_ROOT) + path.sep) || path.resolve(DEMO_ROOT) === ROOT) {
    throw new Error('Demo data root must be isolated from application and production data.');
  }
}
const DATA_DIR = DEMO ? path.join(DEMO_ROOT, 'fridges') : process.env.FRIDGE_DATA_DIR || path.join(ROOT, 'server/data/fridges');
const DIRECTORY_PATH = DEMO ? path.join(DEMO_ROOT, 'boards.json') : process.env.BOARD_DIRECTORY_PATH || path.join(ROOT, 'server/data/boards.json');
const UPLOAD_DIR = DEMO ? path.join(DEMO_ROOT, 'uploads') : process.env.FRIDGE_UPLOAD_DIR || path.join(ROOT, 'server/data/uploads');
const MAX_BODY_BYTES = 4 * 1024 * 1024;
function envLimit(name, fallback, maximum) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new Error(`Invalid ${name} limit.`);
  return value;
}
const MAX_UPLOAD_BYTES = envLimit('FRIDGE_MAX_UPLOAD_BYTES', MAX_BODY_BYTES, MAX_BODY_BYTES);
const MAX_ACTIVE_REQUESTS = envLimit('FRIDGE_MAX_ACTIVE_REQUESTS', 32, 256);
const MAX_ACTIVE_MUTATIONS = envLimit('FRIDGE_MAX_ACTIVE_MUTATIONS', 8, 32);
if (MAX_ACTIVE_MUTATIONS >= MAX_ACTIVE_REQUESTS) throw new Error('Request limit must reserve read capacity.');
let activeRequests = 0; let activeMutations = 0;
const TEST_CONFIG = process.env.FRIDGE_TEST_CONFIG === '1';
const idleTimeoutMs = TEST_CONFIG ? Number(process.env.FRIDGE_TEST_IDLE_MS || 300000) : 300000;
const RESET_MS = TEST_CONFIG ? Number(process.env.FRIDGE_TEST_RESET_MS || 14400000) : 14400000;
if (![idleTimeoutMs, RESET_MS].every((value) => Number.isSafeInteger(value) && value > 0 && value <= 2147483647)) throw new Error('Invalid idle/reset interval.');
const auth = new PinAuth({ filePath: path.join(path.dirname(DIRECTORY_PATH), '.pin-credentials.json'), idleTimeoutMs });
const boardStore = new FileBoardStore({ dataDir: DATA_DIR });
const boardDirectory = new BoardDirectoryStore({ filePath: DIRECTORY_PATH });
const legacyPinUpgrade = createLegacyPinUpgrade({ auth, getBoard, demo: DEMO });
const imageStore = new FileImageStore({ uploadDir: UPLOAD_DIR, maxInputBytes: MAX_UPLOAD_BYTES,
  maxOutputBytes: envLimit('FRIDGE_MAX_IMAGE_OUTPUT_BYTES', MAX_BODY_BYTES, MAX_BODY_BYTES),
  maxPixels: envLimit('FRIDGE_MAX_IMAGE_PIXELS', 16000000, 16000000),
  maxBytes: envLimit('FRIDGE_UPLOAD_QUOTA_BYTES', DEMO ? 67108864 : 1073741824, 1073741824),
  maxFiles: envLimit('FRIDGE_UPLOAD_QUOTA_FILES', DEMO ? 128 : 4096, 16384),
});
let initialization;
let demoMeta = null;
let demoTimer;
let barrier = Promise.resolve();
const rateBuckets = new Map();
const WRITE_WINDOW = envLimit('FRIDGE_WRITE_RATE_WINDOW_MS', 60000, 86400000);
const WRITE_LIMIT = envLimit('FRIDGE_WRITE_RATE_LIMIT', 60, 100000);
function serial(work) {
  const result = barrier.then(work);
  barrier = result.catch(() => {});
  return result;
}
function fail(statusCode, message, code) { throw Object.assign(new Error(message), { statusCode, code }); }
async function persistBoard(id, value) {
  const result = await boardStore.write(id, value);
  if (!result.ok) fail(result.status || 500, result.error, result.code);
  return result;
}
function token(request) { return request.headers['x-fridge-session']; }
function requireCapability(request, board, capability) {
  // An explicit stale credential must not silently fall back to open editing.
  if (token(request) !== undefined && !auth.session(token(request))) fail(401, 'Session expired. Unlock again.', 'SESSION_EXPIRED');
  const access = accessFor(request, board);
  if (!access.capabilities[capability]) fail(403, 'Insufficient board permissions.');
  return access;
}
function accessFor(request, board) {
  const session = auth.session(token(request));
  const relevant = session && (session.scope === 'instance' || (board && session.boardId === board.id));
  const role = relevant ? session.role : board && board.editorMode === 'open' ? 'editor' : 'viewer';
  const admin = role === 'superadmin' || role === 'admin';
  return {
    role,
    editorMode: board ? board.editorMode || 'pin' : null,
    expiresAt: relevant ? session.expiresAt : null,
    idleTimeoutMs,
    capabilities: { editItems: admin || role === 'editor', manageLocks: admin, manageBoard: admin, manageInstance: role === 'superadmin' },
  };
}
function securityHeaders(extra = {}) {
  const collector = DEMO_ANALYTICS ? ` ${DEMO_ANALYTICS.origin}` : '';
  return { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': `default-src 'self'; script-src 'self'${collector}; style-src 'self'; img-src 'self' data:${collector}; connect-src 'self'${collector}; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`, ...extra };
}
function send(response, status, body, headers = {}) { response.writeHead(status, securityHeaders(headers)); response.end(body); }
function sendJson(response, status, value, headers = {}) {
  // Keep exception-derived JSON explicitly typed and escape HTML metacharacters
  // on the wire without changing any JSON.parse value (unlike HTML entities).
  response.writeHead(status, securityHeaders({ ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }));
  response.end(JSON.stringify(value).replace(/[<>&]/g, (character) => ({ '<': '\\u003c', '>': '\\u003e', '&': '\\u0026' })[character]));
}
function checkPinRate(key, limit = 5) {
  if (auth.throttle(key, limit)) return;
  const retryAfter = Math.max(1, Math.ceil(((auth.attempts.get(key)?.until || Date.now() + 60000) - Date.now()) / 1000));
  throw Object.assign(new Error('Too many PIN attempts. Try again shortly.'), { statusCode: 429, code: 'PIN_RATE_LIMITED', retryAfter });
}
const BODY_TIMEOUT_MS = TEST_CONFIG ? Number(process.env.FRIDGE_TEST_BODY_MS || 15000) : 15000;
if (!Number.isSafeInteger(BODY_TIMEOUT_MS) || BODY_TIMEOUT_MS <= 0 || BODY_TIMEOUT_MS > 2147483647) throw new Error('Invalid body deadline.');
const bufferedBodies = new WeakMap();
function readRawBody(request, limit = MAX_BODY_BYTES) {
  const buffer = bufferedBodies.get(request);
  if (!buffer) throw new Error('Request body was not buffered.');
  if (buffer.length > limit) fail(413, 'Request body too large.');
  return buffer;
}
function bufferBody(request, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    const cleanup = () => {
      clearTimeout(timer);
      request.removeListener('data', onData); request.removeListener('end', onEnd);
      request.removeListener('error', onError); request.removeListener('aborted', onAbort);
    };
    const onError = (error) => {
      cleanup(); chunks.length = 0; request.pause();
      reject(Object.assign(error, { closeRequest: true }));
    };
    const onAbort = () => onError(Object.assign(new Error('Request aborted.'), { statusCode: 400 }));
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) return onError(Object.assign(new Error('Request body too large.'), { statusCode: 413 }));
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); bufferedBodies.set(request, Buffer.concat(chunks, size)); resolve(); };
    // An absolute deadline, not a socket idle timer: trickling bytes cannot renew it.
    const timer = setTimeout(() => onError(Object.assign(new Error('Request body timed out.'), { statusCode: 408 })), BODY_TIMEOUT_MS);
    if (Number(request.headers['content-length']) > limit) return onError(Object.assign(new Error('Request body too large.'), { statusCode: 413 }));
    request.on('data', onData); request.on('end', onEnd);
    request.on('error', onError); request.on('aborted', onAbort);
  });
}
async function readJson(request) {
  let value;
  try { value = JSON.parse((await readRawBody(request)).toString('utf8')); }
  catch (error) { if (error.statusCode) throw error; fail(400, 'Invalid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'JSON object required.');
  return value;
}
function clientIp(request) {
  const ip = request.socket.remoteAddress || 'unknown';
  const trusted = (process.env.FRIDGE_TRUSTED_PROXIES || '').split(',').map((v) => v.trim());
  // Forwarded identity is accepted only from explicitly configured trusted proxies.
  if (process.env.FRIDGE_TRUST_PROXY === '1' && trusted.includes(ip)) {
    const forwarded = request.headers['x-forwarded-for'];
    if (typeof forwarded === 'string') return forwarded.split(',').map((v) => v.trim()).reverse().find((v) => !trusted.includes(v)) || ip;
  }
  return ip;
}
function checkWriteRate(request, id) {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) if (bucket.until <= now) rateBuckets.delete(key);
  const key = `${clientIp(request)}:${id}`;
  const bucket = rateBuckets.get(key) || { count: 0, until: now + WRITE_WINDOW };
  if (bucket.count >= WRITE_LIMIT || (!rateBuckets.has(key) && rateBuckets.size >= 4096)) fail(429, 'Too many write requests. Try again shortly.');
  bucket.count++; rateBuckets.set(key, bucket);
}
async function getBoard(id) {
  if (!BOARD_ID_PATTERN.test(id || '')) fail(400, 'Invalid board id.');
  const result = await boardStore.read(id);
  if (!result.ok) fail(result.status, result.error);
  return result.value;
}
function checkGeneration(value) {
  if (DEMO && value !== demoMeta.generation) fail(409, 'The demo has reset. Reload the board.', 'DEMO_RESET');
}
function bootstrapPayload(pathname = '/') {
  const match = pathname.match(/^\/b\/([a-z0-9][a-z0-9-]{2,62}[a-z0-9])$/);
  return { mode: 'selfhost', boardId: DEMO && pathname === '/' ? 'demo-board' : match ? match[1] : '', apiBase: '/api/boards', legacyApiBase: '/api/fridges', demo: DEMO,
    nextResetAt: demoMeta ? demoMeta.nextResetAt : null, generation: demoMeta ? demoMeta.generation : null,
    ...(DEMO_ANALYTICS ? { analytics: DEMO_ANALYTICS } : {}),
    capabilities: { namedBoards: true, fileStorage: true, pinRoles: true } };
}
async function initialize() {
  if (DEMO) {
    await fsp.mkdir(DEMO_ROOT, { recursive: true });
    // Reject symlink aliases before any credentials, seed files or resets are written.
    const realRoot = await fsp.realpath(DEMO_ROOT);
    const candidates = [path.join(ROOT, 'server/data'), process.env.FRIDGE_DATA_DIR, process.env.FRIDGE_UPLOAD_DIR, process.env.BOARD_DIRECTORY_PATH].filter(Boolean);
    for (const candidate of candidates) {
      let realTarget = path.resolve(candidate);
      try { realTarget = await fsp.realpath(candidate); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (pathsOverlap(realRoot, realTarget)) throw new Error('Demo root aliases production storage.');
    }
  }
  await auth.initialize(process.env.FRIDGE_SUPERADMIN_PIN || process.env.SELFHOST_SUPERADMIN_PIN, process.env.FRIDGE_SUPERADMIN_PIN_HASH);
  if (DEMO) {
    try { demoMeta = JSON.parse(await fsp.readFile(path.join(DEMO_ROOT, 'demo.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!demoMeta || !Number.isFinite(demoMeta.nextResetAt) || typeof demoMeta.generation !== 'string' || Date.now() >= demoMeta.nextResetAt || !(await boardStore.readOptional('demo-board'))) await resetDemo();
    else scheduleReset();
  }
}
function initializeServer() { return initialization ||= initialize(); }
function scheduleReset() {
  clearTimeout(demoTimer);
  demoTimer = setTimeout(() => {
    serial(async () => {
      if (Date.now() >= demoMeta.nextResetAt) await resetDemo();
      else scheduleReset();
    }).catch((error) => {
      logger.error(error);
      demoTimer = setTimeout(scheduleReset, 1000);
      demoTimer.unref();
    });
  }, Math.max(1, demoMeta.nextResetAt - Date.now()));
  demoTimer.unref();
}
let resetPending = null;
const activeReads = new Set();
async function resetDemo() {
  // Readers see either complete generation; slow bodies never enter this gate.
  resetPending = (async () => { await Promise.all([...activeReads]); await resetDemoContents(); })();
  try { await resetPending; } finally { resetPending = null; }
}
async function resetDemoContents() {
  const next = { nextResetAt: Date.now() + RESET_MS, generation: crypto.randomBytes(16).toString('hex') };
  await fsp.mkdir(DEMO_ROOT, { recursive: true });
  // Publish the deadline last so a crashed reset is caught up on the next startup.
  await fsp.rm(UPLOAD_DIR, { recursive: true, force: true });
  await fsp.rm(DATA_DIR, { recursive: true, force: true });
  boardStore.cache.clear();
  const now = new Date().toISOString();
  const seed = validateBoardState(createDemoSeed());
  if (!seed.ok) throw new Error(`Invalid demo seed: ${seed.error}`);
  await persistBoard('demo-board', { version: 1, id: 'demo-board', title: 'FridgeShare public demo', editorMode: 'open', revision: 0, savedAt: now, updatedAt: now, ...seed.value, generation: next.generation, changes: [] });
  await boardDirectory.writeData({ version: 1, boards: [{ slug: 'demo-board', title: 'FridgeShare public demo', createdAt: now, updatedAt: now }] });
  auth.revoke((session) => session.scope === 'board');
  const temporary = path.join(DEMO_ROOT, 'demo.json.tmp');
  await fsp.writeFile(temporary, JSON.stringify(next));
  await fsp.rename(temporary, path.join(DEMO_ROOT, 'demo.json'));
  demoMeta = next;
  scheduleReset();
}
async function handleAuth(request, response, url) {
  if (url.pathname === '/api/auth/unlock' && request.method === 'POST') {
    // Rate limiting is deliberately before JSON parsing and any KDF work. A second
    // scope-independent bucket prevents bypasses by changing board IDs/roles.
    const ip = clientIp(request);
    checkPinRate(`unlock-client:${ip}`, 60);
    const input = await readJson(request);
    let key; let value; let board;
    if (input.scope === 'instance') { key = 'instance'; value = { scope: 'instance', role: 'superadmin' }; }
    else if (input.scope === 'board' && ['admin', 'editor'].includes(input.role)) {
      board = await getBoard(input.boardId);
      key = `board:${board.id}:${input.role}`; value = { scope: 'board', boardId: board.id, role: input.role };
    } else fail(400, 'Invalid unlock scope.');
    checkPinRate(`unlock-scope:${ip}:${key}`);
    if (!validPin(input.pin)) fail(400, 'PIN must be exactly eight digits.');
    if (!await auth.verify(key, input.pin)) fail(403, 'Incorrect PIN.');
    auth.attempts.delete(`unlock-scope:${ip}:${key}`);
    const session = auth.issue(value);
    return sendJson(response, 200, { session, access: accessFor({ headers: { 'x-fridge-session': session } }, board) });
  }
  if (url.pathname === '/api/auth/session' && request.method === 'GET') {
    const id = url.searchParams.get('boardId');
    return sendJson(response, 200, { access: accessFor(request, id ? await getBoard(id) : null) });
  }
  if (url.pathname === '/api/auth/activity' && request.method === 'POST') {
    const input = await readJson(request);
    const board = input.boardId ? await getBoard(input.boardId) : null;
    const session = auth.session(token(request));
    if (session && (session.scope === 'instance' || (board && session.boardId === board.id))) auth.activity(token(request));
    return sendJson(response, 200, { access: accessFor(request, board) });
  }
  if (url.pathname === '/api/auth/signout' && request.method === 'POST') {
    auth.sessions.delete(token(request)); return sendJson(response, 200, { ok: true });
  }
  fail(405, 'Method not allowed.');
}
async function handleInstancePin(request, response) {
  if (request.method !== 'PUT') fail(405, 'Method not allowed.');
  requireCapability(request, null, 'manageInstance');
  checkPinRate(`change-instance:${clientIp(request)}`);
  const input = await readJson(request);
  if (!await auth.verify('instance', input.currentPin)) fail(403, 'Incorrect current PIN.');
  await auth.setPin('instance', input.newPin);
  auth.revoke((session) => session.scope === 'instance');
  sendJson(response, 200, { ok: true });
}
async function listSelfhostBoards() {
  const boards = await boardStore.list();
  return boards.map((board) => ({ slug: board.id, title: board.title || board.id, createdAt: board.savedAt, updatedAt: board.updatedAt, editorMode: board.editorMode, url: `/b/${board.id}` }));
}
async function deleteBoard(request, response, id) {
  requireCapability(request, null, 'manageInstance');
  if (DEMO) fail(403, 'Demo board deletion is disabled.');
  await getBoard(id);
  await boardDirectory.delete(id); await boardStore.delete(id); await auth.deleteBoard(id);
  sendJson(response, 200, { ok: true });
}
async function handleDirectory(request, response, url) {
  if (url.pathname === '/api/selfhost/boards' && request.method === 'GET') return sendJson(response, 200, { boards: legacyPinUpgrade.list(await listSelfhostBoards(), request), adminRequired: true, canEdit: accessFor(request, null).capabilities.manageInstance });
  const setup = url.pathname.match(/^\/api\/selfhost\/boards\/([a-z0-9-]{4,64})\/admin-pin$/);
  if (setup) {
    if (request.method !== 'POST') fail(405, 'Method not allowed.');
    return sendJson(response, 200, await legacyPinUpgrade.initialize(request, setup[1], await readJson(request)));
  }
  if (url.pathname === '/api/selfhost/boards' && request.method === 'POST') {
    requireCapability(request, null, 'manageInstance');
    if (DEMO) fail(403, 'Demo board creation is disabled.');
    const input = await readJson(request);
    if (typeof input.slug !== 'string' || !BOARD_SLUG_PATTERN.test(input.slug)) fail(400, 'Invalid board slug.');
    if (!validPin(input.adminPin) || !['open', 'pin'].includes(input.editorMode) || (input.editorMode === 'pin' && !validPin(input.editorPin))) fail(400, 'Valid admin PIN and editor mode/PIN required.');
    if (await boardStore.readOptional(input.slug)) fail(409, 'Board already exists.');
    const result = await boardDirectory.create(input);
    if (!result.ok) fail(result.status, result.error);
    await auth.setPin(`board:${input.slug}:admin`, input.adminPin);
    if (input.editorMode === 'pin') await auth.setPin(`board:${input.slug}:editor`, input.editorPin);
    await persistBoard(input.slug, { version: 1, id: input.slug, title: result.board.title, editorMode: input.editorMode, savedAt: result.board.createdAt, updatedAt: result.board.updatedAt, revision: 0, theme: 'classic-white', items: [], changes: [] });
    return sendJson(response, 201, { board: { ...result.board, editorMode: input.editorMode }, url: `/b/${input.slug}` });
  }
  const match = url.pathname.match(/^\/api\/selfhost\/boards\/([a-z0-9-]{4,64})$/);
  if (match && request.method === 'DELETE') return deleteBoard(request, response, match[1]);
  fail(404, 'Not found.');
}
async function handleSettings(request, response, board, action) {
  requireCapability(request, board, 'manageBoard');
  if (action === 'settings' && request.method === 'GET') return sendJson(response, 200, { title: board.title, editorMode: board.editorMode });
  if (action === 'admin-pin' && request.method === 'PUT') {
    checkPinRate(`change-admin:${clientIp(request)}`);
    const input = await readJson(request);
    if (!await auth.verify(`board:${board.id}:admin`, input.currentPin)) fail(403, 'Incorrect current PIN.');
    await auth.setPin(`board:${board.id}:admin`, input.newPin);
    auth.revoke((session) => session.boardId === board.id && session.role === 'admin');
    return sendJson(response, 200, { ok: true });
  }
  if (action === 'settings' && request.method === 'PATCH') {
    const input = await readJson(request);
    if (input.editorMode !== undefined && !['open', 'pin'].includes(input.editorMode)) fail(400, 'Invalid editor mode.');
    const mode = input.editorMode || board.editorMode;
    if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 80)) fail(400, 'Invalid board title.');
    if (input.editorPin !== undefined && !validPin(input.editorPin)) fail(400, 'PIN must be exactly eight digits.');
    if (mode === 'pin' && !input.editorPin && !auth.credentials[`board:${board.id}:editor`]) fail(400, 'Editor PIN required.');
    if (input.editorPin) await auth.setPin(`board:${board.id}:editor`, input.editorPin);
    if (input.editorPin || mode !== board.editorMode) auth.revoke((session) => session.boardId === board.id && session.role === 'editor');
    const next = { ...board, title: input.title === undefined ? board.title : input.title.trim(), editorMode: mode };
    await persistBoard(board.id, next);
    return sendJson(response, 200, { title: next.title, editorMode: next.editorMode });
  }
  fail(405, 'Method not allowed.');
}
function requireUploadedDemoImages(input) {
  if (!DEMO) return;
  const check = (src) => {
    if (typeof src === 'string' && /^data:/i.test(src)) {
      fail(415, 'Use photo upload so images can be validated before sharing.', 'INLINE_IMAGES_DISABLED');
    }
  };
  for (const item of Array.isArray(input.items) ? input.items : []) check(item?.src);
  for (const op of Array.isArray(input.ops) ? input.ops : []) {
    check(op?.item?.src);
    check(op?.patch?.src);
  }
}
async function handleBoardApi(request, response, url) {
  const match = url.pathname.match(/^\/api\/(?:boards|fridges)\/([a-z0-9-]{4,64})(?:\/(changes|settings|admin-pin))?$/);
  if (!match) fail(404, 'Not found.');
  const id = match[1]; const action = match[2];
  if (request.method === 'DELETE' && !action) return deleteBoard(request, response, id);
  const board = await getBoard(id);
  if (action === 'settings' || action === 'admin-pin') return handleSettings(request, response, board, action);
  if (request.method === 'GET') {
    if (!action) return sendJson(response, 200, publicBoardState(board));
    const input = Number(url.searchParams.get('since') || 0);
    const since = Number.isSafeInteger(input) && input >= 0 ? input : 0;
    const history = board.changes || [];
    const revision = getRevision(board);
    const needsSnapshot = since > revision || (since < revision && (!history.length || since < history[0].revision - 1 || history.at(-1).revision < revision));
    return sendJson(response, 200, { revision, generation: board.generation || null, changes: publicBoardChanges(board, since), needsSnapshot, ...(needsSnapshot ? { state: publicBoardState(board) } : {}) });
  }
  if (action) fail(405, 'Method not allowed.');
  if (!['PUT', 'PATCH'].includes(request.method)) fail(405, 'Method not allowed.');
  const access = requireCapability(request, board, request.method === 'PUT' ? 'manageBoard' : 'editItems');
  checkWriteRate(request, id);
  const input = await readJson(request);
  checkGeneration(input.generation);
  // Legacy inline photos remain supported on private installs, but may not bypass
  // upload decoding, pixel limits and metadata removal in the public sandbox.
  requireUploadedDemoImages(input);
  if (request.method === 'PUT') {
    if (input.forceOverwrite !== true && Number.isSafeInteger(input.baseRevision) && input.baseRevision < board.revision) fail(409, 'Board has newer changes.', 'REVISION_CONFLICT');
    const state = validateBoardState({ ...input, bounds: Object.prototype.hasOwnProperty.call(input, 'bounds') ? input.bounds : board.bounds });
    if (!state.ok) fail(state.status || 400, state.error, state.code);
    const now = new Date().toISOString();
    const written = await persistBoard(id, { ...board, ...state.value, revision: board.revision + 1, savedAt: now, updatedAt: now });
    return sendJson(response, 200, publicBoardState(written.value));
  }
  const result = applyBoardOps(board, input, { canManage: access.capabilities.manageLocks });
  if (!result.ok) fail(result.status || 400, result.error, result.code);
  if (!result.duplicate) result.value = (await persistBoard(id, result.value)).value;
  // Persistence may prune further to satisfy its serialized-byte budget.
  result.change = result.value.changes.find(change => change.opId === input.opId) || null;
  sendJson(response, 200, { ...publicBoardState(result.value), change: result.change, duplicate: result.duplicate });
}
async function handleUpload(request, response, url) {
  if (request.method !== 'POST') fail(405, 'Method not allowed.');
  const board = await getBoard(url.searchParams.get('boardId'));
  requireCapability(request, board, 'editItems');
  checkGeneration(request.headers['x-fridge-generation']);
  checkWriteRate(request, board.id);
  const buffer = await readRawBody(request, MAX_UPLOAD_BYTES);
  const result = await imageStore.write({ buffer, contentType: request.headers['content-type'] });
  if (!result.ok) fail(result.status, result.error);
  sendJson(response, 201, { src: `/api/assets/${result.assetId}`, assetId: result.assetId, contentType: result.contentType, byteSize: result.byteSize, generation: board.generation || null });
}
async function handleAsset(request, response, url) {
  if (!['GET', 'HEAD'].includes(request.method)) fail(405, 'Method not allowed.');
  const id = url.pathname.slice('/api/assets/'.length);
  if (!isValidAssetId(id)) fail(400, 'Invalid asset id.');
  const result = await imageStore.read(id);
  if (!result.ok) fail(result.status, result.error);
  send(response, 200, request.method === 'HEAD' ? undefined : result.buffer, { 'Content-Type': result.contentType, 'Content-Length': String(result.byteSize), 'Cache-Control': DEMO ? 'no-store' : 'public, max-age=31536000, immutable' });
}
const staticFiles = new Map([['/styles.css', 'styles.css'], ...['emoji-data', 'fridge-bounds', 'fridge-items', 'fridge-themes', 'fridge-storage', 'fridge-canvas', 'fridge-access', 'demo-analytics', 'app-local', 'app-fridge', 'app-selfhost'].map((name) => [`/src/${name}.js`, `src/${name}.js`])]);
async function handleDemoAsset(request, response, url) {
  if (!['GET', 'HEAD'].includes(request.method)) fail(405, 'Method not allowed.');
  const match = url.pathname.match(/^\/api\/demo-assets\/(cat|dog)\.jpg$/);
  if (!match) fail(404, 'Not found.');
  const bytes = await fsp.readFile(path.join(__dirname, 'demo-assets', `${match[1]}.jpg`));
  send(response, 200, request.method === 'HEAD' ? undefined : bytes, {
    'Content-Type': 'image/jpeg', 'Content-Length': String(bytes.length), 'Cache-Control': 'no-cache',
  });
}
async function handleStatic(request, response, url) {
  if (!['GET', 'HEAD'].includes(request.method)) fail(405, 'Method not allowed.');
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { fail(404, 'Not found.'); }
  if (pathname.includes('..')) fail(403, 'Forbidden');
  const relative = pathname === '/' ? DEMO ? 'fridge.html' : 'selfhost.html' : pathname === '/selfhost' ? 'selfhost.html' : pathname === '/local' ? 'index.html' : /^\/b\/[a-z0-9][a-z0-9-]{2,62}[a-z0-9]$/.test(pathname) ? 'fridge.html' : staticFiles.get(pathname);
  if (!relative) fail(404, 'Not found.');
  const filePath = path.join(ROOT, relative);
  const mime = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  const stat = await fsp.stat(filePath);
  response.writeHead(200, securityHeaders({ 'Content-Type': mime[path.extname(relative)] || 'application/octet-stream', 'Content-Length': String(stat.size), 'Cache-Control': 'no-cache' }));
  if (request.method === 'HEAD') response.end(); else fs.createReadStream(filePath).pipe(response);
}
const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    const isRead = ['GET', 'HEAD'].includes(request.method);
    // Admission includes ingestion, serialized queue, handler and response lifetime.
    if (activeRequests >= MAX_ACTIVE_REQUESTS || (!isRead && activeMutations >= MAX_ACTIVE_MUTATIONS)) {
      throw Object.assign(new Error('Server is busy. Try again shortly.'), { statusCode: 503, code: 'SERVER_BUSY', retryAfter: 1, closeRequest: true });
    }
    activeRequests++; if (!isRead) activeMutations++;
    let handling = true; let ended = false; let released = false;
    const release = () => {
      if (handling || !ended || released) return;
      released = true; activeRequests--; if (!isRead) activeMutations--;
      bufferedBodies.delete(request);
    };
    request.releaseAdmission = () => { handling = false; release(); };
    response.once('finish', () => { ended = true; release(); });
    response.once('close', () => { ended = true; release(); });
    if (!isRead) await bufferBody(request, url.pathname === '/api/selfhost/uploads' ? MAX_UPLOAD_BYTES : MAX_BODY_BYTES);
    await initializeServer();
    const dispatch = async () => {
      if (url.pathname === '/api/bootstrap') {
        if (request.method !== 'GET') fail(405, 'Method not allowed.');
        const pathname = url.searchParams.get('path') || '/';
        if (pathname !== '/' && !/^\/b\/[a-z0-9][a-z0-9-]{2,62}[a-z0-9]$/.test(pathname)) fail(400, 'Invalid board path.');
        return sendJson(response, 200, bootstrapPayload(pathname));
      }
      if (url.pathname.startsWith('/api/auth/')) return await handleAuth(request, response, url);
      if (url.pathname === '/api/instance/pin') return await handleInstancePin(request, response);
      if (url.pathname === '/api/selfhost/uploads') return await handleUpload(request, response, url);
      if (url.pathname.startsWith('/api/selfhost/')) return await handleDirectory(request, response, url);
      if (url.pathname.startsWith('/api/assets/')) return await handleAsset(request, response, url);
      if (url.pathname.startsWith('/api/demo-assets/')) return await handleDemoAsset(request, response, url);
      if (url.pathname.startsWith('/api/')) return await handleBoardApi(request, response, url);
      await handleStatic(request, response, url);
    };
    if (!isRead) {
      await serial(async () => {
        if (DEMO && Date.now() >= demoMeta.nextResetAt) await resetDemo();
        // All handlers now authorize against live state after bounded ingestion.
        await dispatch();
      });
    } else {
      if (DEMO && Date.now() >= demoMeta.nextResetAt) await serial(async () => {
        if (Date.now() >= demoMeta.nextResetAt) await resetDemo();
      });
      while (resetPending) await resetPending;
      let release;
      const reading = new Promise((resolve) => { release = resolve; });
      activeReads.add(reading);
      try { await dispatch(); } finally { activeReads.delete(reading); release(); }
    }
  } catch (error) {
    if (error.closeRequest) {
      response.setHeader('Connection', 'close');
      response.once('finish', () => request.destroy());
      if (request.aborted) request.destroy();
    }
    if (!response.headersSent) {
      if (!error.statusCode) logger.error(error);
      const status = error.statusCode || 500;
      const codes = { 400: 'INVALID_REQUEST', 401: 'SESSION_EXPIRED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 405: 'METHOD_NOT_ALLOWED', 408: 'REQUEST_TIMEOUT', 409: 'CONFLICT', 413: 'PAYLOAD_TOO_LARGE', 415: 'UNSUPPORTED_MEDIA_TYPE', 429: 'RATE_LIMITED' };
      const code = error.statusCode && error.code || codes[status] || 'INTERNAL_ERROR';
      sendJson(response, status, { error: error.statusCode ? error.message : 'Internal server error.', code, ...(code === 'DEMO_RESET' ? { generation: demoMeta.generation, nextResetAt: demoMeta.nextResetAt } : {}) }, error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {});
    } else response.end();
  } finally { request.releaseAdmission?.(); }
});
if (require.main === module) initializeServer().then(() => server.listen(Number(process.env.PORT || 4173))).catch((error) => { logger.error(error); process.exitCode = 1; });
module.exports = { bootstrapPayload, initializeServer, safeCompare, server, validateBoardState };
