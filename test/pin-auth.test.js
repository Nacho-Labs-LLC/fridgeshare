const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { PinAuth, hashPin } = require('../apps/selfhost/pin-auth');

test('PIN credentials are salted, exact eight-digit strings; sessions expire without GET renewal', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pin-auth-'));
  let now = 1000;
  const auth = new PinAuth({ filePath: path.join(root, 'private.json'), idleTimeoutMs: 50, now: () => now });
  try {
    await auth.initialize('00123456');
    await assert.rejects(auth.setPin('bad', 12345678));
    await auth.setPin('board:test:admin', '00123456');
    assert.notDeepEqual(auth.credentials.instance, auth.credentials['board:test:admin']);
    assert.equal((await fs.readFile(auth.filePath, 'utf8')).includes('00123456'), false);
    assert.equal(await auth.verify('instance', '00123456'), true);
    assert.equal(await auth.verify('instance', 123456), false);
    const token = auth.issue({ scope: 'instance', role: 'superadmin' });
    now = 1049;
    assert.equal(auth.session(token).role, 'superadmin');
    now = 1050;
    assert.equal(auth.session(token), null);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('unprovisioned auth fails closed; operator hash provisioning persists without env override on restart', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'operator-pin-'));
  const filePath = path.join(root, 'private.json');
  try {
    await fs.writeFile(path.join(root, '.admin-token'), 'legacy-secret');
    const auth = new PinAuth({ filePath }); await auth.initialize();
    assert.equal(await auth.verify('instance', '12345678'), false);
    assert.equal(auth.credentials.instance, undefined);
    const value = await hashPin('00123456'); await auth.initialize(undefined, JSON.stringify(value));
    assert.equal(await auth.verify('instance', '00123456'), true);
    const restarted = new PinAuth({ filePath }); await restarted.initialize('99999999');
    assert.equal(await restarted.verify('instance', '00123456'), true);
    assert.equal(await restarted.verify('instance', '99999999'), false);
    assert.equal(restarted.sessions.size, 0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
test('session and attempt maps stay bounded and stale attempts are removed', () => {
  let now = 0;
  const auth = new PinAuth({ filePath: '/unused', now: () => now });
  for (let i = 0; i < 4100; i++) auth.issue({ role: 'admin' });
  assert.equal(auth.sessions.size, 4096);
  for (let i = 0; i < 4100; i++) auth.throttle(`client:${i}`);
  assert.equal(auth.attempts.size, 4096);
  assert.equal(auth.throttle('overflow'), false);
  now = 60001;
  assert.equal(auth.throttle('fresh'), true);
  assert.equal(auth.attempts.size, 1);
});
