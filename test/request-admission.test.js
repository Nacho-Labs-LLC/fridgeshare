const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
async function fixture(work, extra = {}, setup = '') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fridge-admission-'));
  const child = spawn(process.execPath, ['-e', `const {server,initializeServer}=require('./apps/selfhost/server'); initializeServer().then(()=>{ ${setup}; server.listen(0,'127.0.0.1',()=>process.send(server.address().port)); });`], {
    cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: dir, FRIDGE_MAX_ACTIVE_MUTATIONS: '2', FRIDGE_MAX_ACTIVE_REQUESTS: '4', ...extra },
  });
  let stderr = ''; child.stderr.on('data', (b) => { stderr += b; });
  try {
    const port = await Promise.race([once(child, 'message').then(([p]) => p), once(child, 'exit').then(() => { throw new Error(stderr); })]);
    await work(`http://127.0.0.1:${port}`, port, dir);
  } finally { child.kill(); await once(child, 'exit').catch(() => {}); await fs.rm(dir, { recursive: true, force: true }); }
}
function slow(port) {
  const req = http.request({ host: '127.0.0.1', port, path: '/api/auth/activity', method: 'POST', headers: { 'Content-Length': 100 } });
  req.on('error', () => {}); req.write('{'); return req;
}
test('unfinished mutation bodies are bounded before buffering, reads remain available, aborted slots release', { timeout: 10000 }, () => fixture(async (base, port) => {
  const bodies = [slow(port), slow(port)];
  try {
    await new Promise((r) => setTimeout(r, 50));
    const denied = await fetch(`${base}/api/auth/activity`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(1000) });
    assert.equal(denied.status, 503); assert.equal(denied.headers.get('retry-after'), '1');
    assert.equal(denied.headers.get('connection'), 'close');
    assert.equal((await denied.json()).code, 'SERVER_BUSY');
    assert.equal((await fetch(`${base}/api/bootstrap`)).status, 200);
    bodies[0].destroy(); await new Promise((r) => setTimeout(r, 50));
    assert.equal((await fetch(`${base}/api/auth/signout`, { method: 'POST', body: '{}' })).status, 200);
  } finally { bodies.forEach((req) => req.destroy()); }
}));
test('API propagates rejected persistence for PUT PATCH and settings without changing disk', () => fixture(async (base, port, dir) => {
  const unlocked = await fetch(base + '/api/auth/unlock', { method: 'POST', body: JSON.stringify({ scope: 'instance', pin: '01234567' }) });
  const { session } = await unlocked.json(); assert.ok(session);
  const boardPath = path.join(dir, 'fridges/demo-board.json');
  const before = await fs.readFile(boardPath, 'utf8');
  const { generation } = await (await fetch(base + '/api/bootstrap')).json();
  for (const [method, suffix, body] of [
    ['PUT', '', { theme: 'classic-white', items: [], generation }],
    ['PATCH', '', { clientId: 'resource-test', opId: 'quota-test', baseRevision: 0, generation, ops: [{ type: 'board.setTheme', theme: 'classic-white' }] }],
    ['PATCH', '/settings', { title: 'No room' }],
  ]) {
    const response = await fetch(base + '/api/boards/demo-board' + suffix, { method, headers: { 'Content-Type': 'application/json', 'X-Fridge-Session': session }, body: JSON.stringify(body) });
    assert.equal(response.status, 413, `${method} ${suffix}`);
    assert.equal((await response.json()).code, 'BOARD_TOO_LARGE');
    assert.equal(await fs.readFile(boardPath, 'utf8'), before);
  }
}, { FRIDGE_SUPERADMIN_PIN: '01234567' }, `const {FileBoardStore}=require('./apps/selfhost/file-board-store'); const write=FileBoardStore.prototype.write; FileBoardStore.prototype.write=function(...args){this.maxPersistedBytes=1;return write.apply(this,args);};`));
test('total request ceiling includes response streams until finish', { timeout: 10000 }, () => fixture(async (base, port) => {
  const bodies = [slow(port), slow(port)];
  const held = Array.from({ length: 2 }, () => fetch(base + '/api/bootstrap', { headers: { 'X-Test-Hold': '1' } }));
  try {
    await new Promise((r) => setTimeout(r, 150));
    const rejected = await fetch(base + '/api/bootstrap');
    assert.equal(rejected.status, 503); assert.equal(rejected.headers.get('retry-after'), '1');
    await Promise.all(held);
    assert.equal((await fetch(base + '/api/bootstrap')).status, 200);
  } finally { bodies.forEach((req) => req.destroy()); await Promise.allSettled(held); }
}, {}, `const http=require('node:http'); const end=http.ServerResponse.prototype.end; http.ServerResponse.prototype.end=function(...args){if(this.req.headers['x-test-hold']){setTimeout(()=>end.apply(this,args),500);return this;}return end.apply(this,args);};`));
test('demo upload quota survives rejection and is reclaimed by scheduled reset', { timeout: 10000 }, () => fixture(async (base, port, dir) => {
  const sharp = require('sharp');
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  const initial = await (await fetch(base + '/api/bootstrap')).json();
  const upload = (generation) => fetch(base + '/api/selfhost/uploads?boardId=demo-board', { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Fridge-Generation': generation }, body: bytes });
  const first = await upload(initial.generation); assert.equal(first.status, 201);
  const asset = await first.json();
  const before = await fs.readdir(path.join(dir, 'uploads'));
  const rejected = await upload(initial.generation); assert.equal(rejected.status, 413);
  assert.deepEqual(await fs.readdir(path.join(dir, 'uploads')), before);
  await new Promise((r) => setTimeout(r, Math.max(1, initial.nextResetAt - Date.now()) + 80));
  const next = await (await fetch(base + '/api/bootstrap')).json(); assert.notEqual(next.generation, initial.generation);
  assert.equal((await fetch(base + asset.src)).status, 404);
  assert.equal((await upload(next.generation)).status, 201);
}, { FRIDGE_UPLOAD_QUOTA_FILES: '1', FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_RESET_MS: '1000' }));
test('PATCH change response follows the successfully persisted history after disk-budget pruning', () => fixture(async (base, port, dir) => {
  const before = await (await fetch(base + '/api/boards/demo-board')).json();
  const response = await fetch(base + '/api/boards/demo-board', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ generation: before.generation, opId: 'pruned-response', ops: [{ type: 'item.update', id: 'demo-edit-me', patch: { text: 'This edit remains visible without retained history.' } }] }),
  });
  assert.equal(response.status, 200);
  const saved = await response.json();
  const disk = JSON.parse(await fs.readFile(path.join(dir, 'fridges/demo-board.json'), 'utf8'));
  assert.deepEqual(disk.changes, []);
  assert.equal(saved.change, null);
  assert.equal(saved.revision, disk.revision);
  assert.equal(saved.items.find(item => item.id === 'demo-edit-me').text, 'This edit remains visible without retained history.');
  const feed = await (await fetch(base + '/api/boards/demo-board/changes?since=' + before.revision)).json();
  assert.equal(feed.needsSnapshot, true);
  assert.deepEqual(feed.changes, []);
  assert.deepEqual(feed.state.items, saved.items);
}, {}, `const {FileBoardStore}=require('./apps/selfhost/file-board-store'); const write=FileBoardStore.prototype.write; FileBoardStore.prototype.write=function(id,payload){this.maxPersistedBytes=Buffer.byteLength(JSON.stringify({...payload,changes:[]},null,2));return write.call(this,id,payload);};`));
test('invalid resource environment limits fail closed at startup', () => {
  const { spawnSync } = require('node:child_process');
  for (const [key, value] of [['FRIDGE_MAX_ACTIVE_REQUESTS', '0'], ['FRIDGE_MAX_ACTIVE_MUTATIONS', '-1'], ['FRIDGE_UPLOAD_QUOTA_BYTES', 'Infinity'], ['FRIDGE_UPLOAD_QUOTA_FILES', '1.5'], ['FRIDGE_MAX_IMAGE_PIXELS', '16000001'], ['FRIDGE_MAX_UPLOAD_BYTES', '4194305'], ['FRIDGE_MAX_IMAGE_OUTPUT_BYTES', '0'], ['FRIDGE_WRITE_RATE_LIMIT', 'NaN'], ['FRIDGE_WRITE_RATE_WINDOW_MS', '-1']]) {
    const result = spawnSync(process.execPath, ['-e', "require('./apps/selfhost/server')"], { cwd: path.join(__dirname, '..'), env: { ...process.env, FRIDGE_DEMO: '', [key]: value }, timeout: 5000 });
    assert.notEqual(result.status, 0, key); assert.match(result.stderr.toString(), /Invalid .* limit/);
  }
});
module.exports = { fixture };
