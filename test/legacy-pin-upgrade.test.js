const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PinAuth } = require('../apps/selfhost/pin-auth');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'legacy-pin-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const auth = new PinAuth({ filePath: path.join(root, '.pin-credentials.json') });
  await auth.initialize('00123456');
  return { root, auth };
}
test('validated credential existence and missing-only initialization persist without overwriting', async t => {
  const { auth, root } = await fixture(t);
  const key = 'board:legacy-board:admin';
  assert.equal(auth.hasPin(key), false);
  auth.credentials[key] = { algorithm: 'scrypt', salt: 'bad', hash: 'bad' };
  assert.equal(auth.hasPin(key), false);
  await auth.initializePinIfMissing(key, '00001234');
  assert.equal(auth.hasPin(key), true);
  await assert.rejects(auth.initializePinIfMissing(key, '00005678'), { statusCode: 409 });
  assert.equal(await auth.verify(key, '00001234'), true);
  const restarted = new PinAuth({ filePath: path.join(root, '.pin-credentials.json') });
  await restarted.initialize();
  assert.equal(await restarted.verify(key, '00001234'), true);
});

test('upgrade helper requires a live instance owner, hides status and preserves board data', async t => {
  const { auth } = await fixture(t);
  const { createLegacyPinUpgrade } = require('../apps/selfhost/legacy-pin-upgrade');
  let now = 0; auth.now = () => now; auth.idleTimeoutMs = 100;
  const board = { id: 'legacy-board', title: 'Original', theme: 'black', items: [{ id: 'note', locked: true }], editToken: 'obsolete' };
  const before = JSON.stringify(board);
  const upgrade = createLegacyPinUpgrade({ auth, getBoard: async () => board });
  const request = session => ({ headers: session ? { 'x-fridge-session': session } : {} });
  const owner = auth.issue({ scope: 'instance', role: 'superadmin' });
  for (const value of [null, { scope: 'board', boardId: board.id, role: 'editor' }, { scope: 'board', boardId: board.id, role: 'admin' }, { scope: 'board', boardId: board.id, role: 'superadmin' }]) {
    const req = request(value && auth.issue(value));
    assert.equal('adminPinSetupRequired' in upgrade.list([{ slug: board.id }], req)[0], false);
    await assert.rejects(upgrade.initialize(req, board.id, { adminPin: '00001234', role: 'superadmin' }), { statusCode: 403 });
  }
  assert.equal(upgrade.list([{ slug: board.id }], request(owner))[0].adminPinSetupRequired, true);
  for (const adminPin of [12345678, '1234567', '123456789', 'abcdefgh', '１２３４５６７８', null]) {
    await assert.rejects(upgrade.initialize(request(owner), board.id, { adminPin }), { statusCode: 400 });
    assert.equal(auth.hasPin(`board:${board.id}:admin`), false);
  }
  const demo = createLegacyPinUpgrade({ auth, getBoard: async () => board, demo: true });
  await assert.rejects(demo.initialize(request(owner), board.id, { adminPin: '00001234' }), { statusCode: 403 });
  assert.equal('adminPinSetupRequired' in demo.list([{ slug: board.id }], request(owner))[0], false);
  now = 100;
  await assert.rejects(upgrade.initialize(request(owner), board.id, { adminPin: '00001234' }), { statusCode: 401 });
  const live = request(auth.issue({ scope: 'instance', role: 'superadmin' }));
  const results = await Promise.allSettled([upgrade.initialize(live, board.id, { adminPin: '00001234' }), upgrade.initialize(live, board.id, { adminPin: '00005678' })]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.statusCode, 409);
  assert.equal(upgrade.list([{ slug: board.id }], live)[0].adminPinSetupRequired, false);
  assert.equal(JSON.stringify(board), before);
});

test('owner authority is rechecked after asynchronous lookup and before credential commit', async t => {
  const { auth } = await fixture(t);
  const { createLegacyPinUpgrade } = require('../apps/selfhost/legacy-pin-upgrade');
  const token = auth.issue({ scope: 'instance', role: 'superadmin' });
  const upgrade = createLegacyPinUpgrade({ auth, getBoard: async () => { auth.sessions.delete(token); return { id: 'legacy-board' }; } });
  await assert.rejects(upgrade.initialize({ headers: { 'x-fridge-session': token } }, 'legacy-board', { adminPin: '00001234' }), { statusCode: 401 });
  assert.equal(auth.hasPin('board:legacy-board:admin'), false);
});

test('owner expiry during PIN hashing prevents a credential commit', async t => {
  const { auth } = await fixture(t);
  const key = 'board:legacy-board:admin';
  let live = true;
  const pending = auth.initializePinIfMissing(key, '00001234', () => {
    if (!live) throw Object.assign(new Error('Session expired.'), { statusCode: 401 });
  });
  live = false;
  await assert.rejects(pending, { statusCode: 401 });
  assert.equal(auth.hasPin(key), false);
});

test('HTTP legacy upgrade is owner-only, non-destructive, missing-only and survives process restart', async t => {
  const { fork } = require('node:child_process');
  const { FileBoardStore } = require('../apps/selfhost/file-board-store');
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'legacy-pin-http-'));
  let child, base;
  async function stop() {
    if (child && child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited; }
  }
  t.after(async () => { await stop(); await fs.rm(root, { recursive: true, force: true }); });
  const store = new FileBoardStore({ dataDir: path.join(root, 'fridges') });
  assert.equal((await store.write('legacy-board', { version: 1, id: 'legacy-board', title: 'Legacy kitchen', theme: 'black', revision: 7, savedAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z', items: [{ id: 'locked-note', type: 'note', text: 'Original', x: 100, y: 100, width: 200, height: 200, locked: true }, { id: 'old-photo', type: 'photo', src: '/api/assets/legacy.jpg', x: 300, y: 200, width: 100, height: 100 }], changes: [], editToken: 'old-token-not-authority' })).ok, true);
  await fs.writeFile(path.join(root, 'boards.json'), JSON.stringify({ version: 1, boards: [{ slug: 'legacy-board', title: 'Legacy kitchen', createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z', editToken: 'old-token-not-authority' }] }));
  await fs.mkdir(path.join(root, 'uploads'));
  await fs.writeFile(path.join(root, 'uploads', 'legacy.jpg'), 'original uploaded bytes');
  const preservedPaths = ['fridges/legacy-board.json', 'boards.json', 'uploads/legacy.jpg'];
  const before = await Promise.all(preservedPaths.map(file => fs.readFile(path.join(root, file), 'utf8')));
  async function start() {
    child = fork(path.join(__dirname, 'runtime/api-fixture.cjs'), { env: { ...process.env, FRIDGE_DEMO: '0', FRIDGE_DATA_DIR: path.join(root, 'fridges'), FRIDGE_UPLOAD_DIR: path.join(root, 'uploads'), BOARD_DIRECTORY_PATH: path.join(root, 'boards.json'), FRIDGE_SUPERADMIN_PIN: '00123456', FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_IDLE_MS: '2500' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    base = await new Promise((resolve, reject) => { child.once('message', message => resolve(`http://127.0.0.1:${message.port}`)); child.once('exit', code => reject(new Error(`Fixture exited ${code}`))); });
  }
  async function req(url, method = 'GET', data, session, extra = {}) {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(session ? { 'X-Fridge-Session': session } : {}), ...extra }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    return { status: response.status, body: await response.json() };
  }
  async function unlock(data) {
    const result = await req('/api/auth/unlock', 'POST', data);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.session;
  }
  const endpoint = '/api/selfhost/boards/legacy-board/admin-pin';
  await start();
  assert.equal((await req(endpoint, 'POST', { adminPin: '00001234', role: 'superadmin' }, undefined, { 'X-Fridge-Edit-Token': 'old-token-not-authority' })).status, 403);
  assert.equal('adminPinSetupRequired' in (await req('/api/selfhost/boards')).body.boards[0], false);
  const owner = await unlock({ scope: 'instance', pin: '00123456' });
  assert.equal((await req('/api/selfhost/boards', 'POST', { slug: 'other-board', title: 'Other', adminPin: '00002222', editorMode: 'pin', editorPin: '00003333' }, owner)).status, 201);
  for (const [role, pin] of [['admin', '00002222'], ['editor', '00003333']]) {
    const session = await unlock({ scope: 'board', boardId: 'other-board', role, pin });
    assert.equal((await req(endpoint, 'POST', { adminPin: '00001234' }, session)).status, 403);
    assert.equal((await req('/api/selfhost/boards', 'GET', undefined, session)).body.boards.every(board => !('adminPinSetupRequired' in board)), true);
  }
  before[1] = await fs.readFile(path.join(root, 'boards.json'), 'utf8');
  assert.deepEqual(JSON.parse(before[1]).boards.find(board => board.slug === 'legacy-board'), { slug: 'legacy-board', title: 'Legacy kitchen', createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z', editToken: 'old-token-not-authority' });
  assert.equal((await req('/api/selfhost/boards', 'GET', undefined, owner)).body.boards.find(board => board.slug === 'legacy-board').adminPinSetupRequired, true);
  const credentialPath = path.join(root, '.pin-credentials.json');
  const originalCredentials = await fs.readFile(credentialPath, 'utf8');
  for (const adminPin of [12345678, '1234567', '123456789', 'abcdefgh', '１２３４５６７８', null]) {
    assert.equal((await req(endpoint, 'POST', { adminPin }, owner)).status, 400);
    assert.equal(await fs.readFile(credentialPath, 'utf8'), originalCredentials);
  }
  const pins = ['00001234', '00005678'];
  const results = await Promise.all(pins.map(adminPin => req(endpoint, 'POST', { adminPin }, owner)));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = pins[results.findIndex(result => result.status === 200)];
  assert.deepEqual(await Promise.all(preservedPaths.map(file => fs.readFile(path.join(root, file), 'utf8'))), before);
  const configuredCredentials = await fs.readFile(credentialPath, 'utf8');
  const unchangedCredentials = JSON.parse(configuredCredentials);
  delete unchangedCredentials['board:legacy-board:admin'];
  assert.deepEqual(unchangedCredentials, JSON.parse(originalCredentials));
  assert.equal((await req(endpoint, 'POST', { adminPin: '00009999' }, owner)).status, 409);
  assert.equal(await fs.readFile(credentialPath, 'utf8'), configuredCredentials);
  assert.equal((await req('/api/selfhost/boards', 'GET', undefined, owner)).body.boards.find(board => board.slug === 'legacy-board').adminPinSetupRequired, false);
  const admin = await unlock({ scope: 'board', boardId: 'legacy-board', role: 'admin', pin: winner });
  assert.equal((await req(endpoint, 'POST', { adminPin: '00009999' }, admin)).status, 403);
  assert.equal((await req('/api/boards/legacy-board/admin-pin', 'PUT', { currentPin: '00009999', newPin: '00001111' }, admin)).status, 403);
  assert.equal((await req('/api/boards/legacy-board/settings', 'PATCH', { editorMode: 'pin', editorPin: '00004444' }, admin)).status, 200);
  const editor = await unlock({ scope: 'board', boardId: 'legacy-board', role: 'editor', pin: '00004444' });
  assert.equal((await req(endpoint, 'POST', { adminPin: '00009999' }, editor)).status, 403);
  assert.equal((await req('/api/boards/legacy-board', 'PATCH', { opId: 'lock-guard', ops: [{ type: 'item.delete', id: 'locked-note' }] }, editor)).status, 403);
  await new Promise(resolve => setTimeout(resolve, 2600));
  const expired = await req(endpoint, 'POST', { adminPin: '00009999' }, owner);
  assert.equal(expired.status, 401); assert.equal(expired.body.code, 'SESSION_EXPIRED');
  const afterSettings = (await req('/api/boards/legacy-board')).body;
  assert.equal(afterSettings.editorMode, 'pin');
  assert.equal(afterSettings.adminPinSetupRequired, undefined);
  assert.equal(afterSettings.adminPin, undefined);
  assert.equal(afterSettings.title, 'Legacy kitchen');
  assert.equal(afterSettings.theme, 'black');
  assert.equal(afterSettings.items.find(item => item.id === 'locked-note').locked, true);
  await stop(); await start();
  await unlock({ scope: 'board', boardId: 'legacy-board', role: 'admin', pin: winner });
  await unlock({ scope: 'board', boardId: 'legacy-board', role: 'editor', pin: '00004444' });
  assert.deepEqual((await req('/api/boards/legacy-board')).body, afterSettings);
  assert.equal(await fs.readFile(path.join(root, 'uploads/legacy.jpg'), 'utf8'), before[2]);
});

test('HTTP demo rejects missing-PIN initialization even for a live instance owner', async t => {
  const { fork } = require('node:child_process');
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'legacy-pin-demo-'));
  const demoRoot = path.join(root, 'demo');
  const child = fork(path.join(__dirname, 'runtime/api-fixture.cjs'), { env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: demoRoot, FRIDGE_DATA_DIR: path.join(root, 'ordinary/fridges'), FRIDGE_UPLOAD_DIR: path.join(root, 'ordinary/uploads'), BOARD_DIRECTORY_PATH: path.join(root, 'ordinary/boards.json'), FRIDGE_SUPERADMIN_PIN: '00123456', FRIDGE_ANALYTICS_SITE_ID: '', FRIDGE_ANALYTICS_ORIGIN: '' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(async () => {
    if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited; }
    await fs.rm(root, { recursive: true, force: true });
  });
  const base = await new Promise((resolve, reject) => { child.once('message', message => resolve(`http://127.0.0.1:${message.port}`)); child.once('exit', code => reject(new Error(`Fixture exited ${code}`))); });
  const unlocked = await fetch(base + '/api/auth/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'instance', pin: '00123456' }) });
  assert.equal(unlocked.status, 200);
  const { session } = await unlocked.json();
  const credentials = await fs.readFile(path.join(demoRoot, '.pin-credentials.json'), 'utf8');
  const response = await fetch(base + '/api/selfhost/boards/demo-board/admin-pin', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fridge-Session': session }, body: JSON.stringify({ adminPin: '00001234' }) });
  assert.equal(response.status, 403);
  assert.equal(await fs.readFile(path.join(demoRoot, '.pin-credentials.json'), 'utf8'), credentials);
  const directory = await (await fetch(base + '/api/selfhost/boards', { headers: { 'X-Fridge-Session': session } })).json();
  assert.equal(directory.boards.every(board => !('adminPinSetupRequired' in board)), true);
});
