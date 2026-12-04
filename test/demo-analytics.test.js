const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fork, spawnSync } = require('node:child_process');
const repo = path.resolve(__dirname, '..');
const origin = 'https://collector.example.test';

async function withServer(extra, run) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'fridge-analytics-'));
  const child = fork(path.join(__dirname, 'runtime/api-fixture.cjs'), [], {
    cwd: repo, env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: path.join(root, 'demo'),
      FRIDGE_DATA_DIR: path.join(root, 'private/fridges'), FRIDGE_UPLOAD_DIR: path.join(root, 'private/uploads'),
      BOARD_DIRECTORY_PATH: path.join(root, 'private/boards.json'), FRIDGE_ANALYTICS_SITE_ID: '', FRIDGE_ANALYTICS_ORIGIN: '', ...extra },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let logs = ''; child.stdout.on('data', c => { logs += c; }); child.stderr.on('data', c => { logs += c; });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Analytics fixture timeout: ${logs}`)), 10000);
      child.once('message', m => { clearTimeout(timer); resolve(m.port); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Analytics fixture exited: ${logs}`)); });
    });
    await run(`http://127.0.0.1:${port}`);
  } finally {
    if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited; }
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('explicit demo analytics exposes only public collector configuration and narrowly extends CSP', async () => {
  await withServer({ FRIDGE_ANALYTICS_SITE_ID: '6', FRIDGE_ANALYTICS_ORIGIN: origin }, async base => {
    const response = await fetch(base + '/api/bootstrap');
    const bootstrap = await response.json();
    assert.deepEqual(bootstrap.analytics, { origin, siteId: '6' });
    const csp = response.headers.get('content-security-policy');
    for (const directive of ['script-src', 'connect-src', 'img-src']) assert.match(csp, new RegExp(`${directive} [^;]*${origin.replaceAll('.', '\\.')}`));
    assert.match(csp, /style-src 'self';/); assert.match(csp, /font-src 'self';/);
    assert.doesNotMatch(csp, /unsafe-|\*/);
    const script = await fetch(base + '/src/demo-analytics.js');
    assert.equal(script.status, 200); assert.match(script.headers.get('content-type'), /javascript/);
  });
});

test('malformed or partial demo analytics fails closed without echoing supplied values', async () => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'fridge-analytics-invalid-'));
  try {
    const invalidOrigins = ['http://collector.example.test', 'javascript:alert(1)', '//collector.example.test',
      'https://user:secret@collector.example.test', 'https://collector.example.test/private',
      'https://collector.example.test?secret', 'https://collector.example.test/#secret',
      'https://collector.example.test\\\\evil', ' https://collector.example.test', 'https://collector.example.test\n',
      'https://collector.example.test/', 'https://collector.example.test?', 'https://collector.example.test#',
      'https://collector.example.test:99999', 'https://collector.example.test/%2e%2e',
      'https://*.example.test', 'https://collector.example.test;script-src', "https://collector.example.test'", 'https://-bad.example.test'];
    const pairs = [...invalidOrigins.map(value => ['6', value]), ...['0', '-1', '01', '6.1', '6;secret', ' 6', '6\n', '9007199254740992', ''].map(value => [value, origin]), ['6', '']];
    for (const [siteId, collector] of pairs) {
      const probe = spawnSync(process.execPath, ['-e', "require('./apps/selfhost/server')"], {
        cwd: repo, encoding: 'utf8', env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: root,
          FRIDGE_ANALYTICS_SITE_ID: siteId, FRIDGE_ANALYTICS_ORIGIN: collector },
      });
      assert.notEqual(probe.status, 0, JSON.stringify([siteId, collector]));
      assert.match(probe.stderr, /Invalid demo analytics configuration/);
      assert.doesNotMatch(probe.stderr, /user:secret|6;secret|alert\(1\)|collector\.example/);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('local analytics guard rejects private bootstraps, non-demo paths and malformed public configuration', async () => {
  const vm = require('node:vm');
  const source = await fs.readFile(path.join(repo, 'src/demo-analytics.js'), 'utf8');
  const valid = { mode: 'selfhost', demo: true, boardId: 'demo-board', analytics: { origin, siteId: '6' } };
  const cases = [
    [{ ...valid, demo: false }, '/'], [{ ...valid, mode: 'local' }, '/'], [{ ...valid, boardId: 'private-board' }, '/'],
    [valid, '/b/private-board'], [valid, '/local'], [{ ...valid, analytics: undefined }, '/'],
    ...['https://user:secret@collector.example.test', 'http://collector.example.test', 'https://collector.example.test/private', 'https://collector.example.test?secret', 'https://collector.example.test#secret', 'https://*.example.test', 'https://collector.example.test;script-src', 'https://collector.example.test\\\\secret', ' https://collector.example.test'].map(value => [{ ...valid, analytics: { origin: value, siteId: '6' } }, '/']),
    ...['0', '01', '-1', '6\n', '6;secret', 6].map(siteId => [{ ...valid, analytics: { origin, siteId } }, '/']),
  ];
  for (const [bootstrap, pathname] of cases) {
    const window = {};
    vm.runInNewContext(source, { window, location: { pathname }, URL });
    window.initDemoAnalytics(bootstrap);
    assert.equal(window._paq, undefined, JSON.stringify([bootstrap, pathname]));
  }
});

test('loader queues array-wrapped callbacks compatible with Matomo, with optional recording plugins absent or present', async () => {
  const vm = require('node:vm');
  const source = await fs.readFile(path.join(repo, 'src/demo-analytics.js'), 'utf8');
  for (const plugins of [false, true]) {
    let trackerDisabled = 0; let globalDisabled = 0;
    const scripts = [];
    const window = plugins ? { Matomo: { HeatmapSessionRecording: { disable() { globalDisabled++; } } } } : {};
    const document = {
      referrer: 'https://ref.example.test/private?secret=referrer#secret',
      querySelector() { return null; }, addEventListener() {},
      createElement() { return {}; }, head: { append(script) { scripts.push(script); } },
    };
    vm.runInNewContext(source, { window, document, location: { pathname: '/', origin: 'https://demo.example.test' }, URL, URLSearchParams });
    window.initDemoAnalytics({ mode: 'selfhost', demo: true, boardId: 'demo-board', analytics: { origin, siteId: '6' } });
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].src, origin + '/matomo.js');
    assert.equal(scripts[0].referrerPolicy, 'no-referrer');
    assert.ok(window._paq.every(Array.isArray), 'Matomo requires arrays for every queue entry, including callbacks');
    const callbacks = window._paq.filter(command => typeof command[0] === 'function');
    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0].length, 1);
    const tracker = plugins ? { HeatmapSessionRecording: { disable() { trackerDisabled++; } } } : {};
    const commands = [];
    // Match the vendor's destructive shift and callback receiver semantics.
    for (const command of window._paq) {
      const name = command.shift();
      if (typeof name === 'function') name.apply(tracker, command);
      else commands.push([name, ...command]);
    }
    const processRequest = commands.find(command => command[0] === 'setCustomRequestProcessing')?.[1];
    assert.equal(typeof processRequest, 'function', 'a final-request privacy boundary must precede pageview');
    assert.ok(commands.findIndex(c => c[0] === 'setCustomRequestProcessing') < commands.findIndex(c => c[0] === 'trackPageView'));
    const raw = new URLSearchParams({ idsite: '6', rec: '1', apiv: '1', r: '123456', h: '12', m: '34', s: '56', cookie: '0', send_image: '0',
      url: 'https://demo.example.test/?query-canary#hash-canary', urlref: 'https://ref.example.test/private?referrer-canary', action_name: 'title-canary',
      tracker_install_check: 'privacy-canary', debug: 'debug-canary', uid: 'identity-canary', dimension1: 'content-canary',
      e_c: 'Demo', e_a: 'Interact' });
    const clean = new URLSearchParams(processRequest(raw.toString()));
    assert.deepEqual(Object.fromEntries(clean), { idsite: '6', rec: '1', apiv: '1', r: '123456', h: '12', m: '34', s: '56', cookie: '0', send_image: '0',
      url: 'https://demo.example.test/', action_name: 'FridgeShare public demo', urlref: 'https://ref.example.test/', e_c: 'Demo', e_a: 'Interact' });
    assert.doesNotMatch(clean.toString(), /canary|tracker_install_check|debug|uid|dimension/);
    assert.equal(new URLSearchParams(processRequest('link=https%3A%2F%2Fgithub.com%2Fprivate%3Flink-canary&e_c=private&e_a=content-canary')).has('link'), false);
    assert.equal(commands.at(-1)[0], 'trackPageView');
    assert.equal(commands.find(command => command[0] === 'setReferrerUrl')[1], 'https://ref.example.test/');
    assert.doesNotMatch(JSON.stringify(commands), /private|secret/);
    assert.equal(trackerDisabled, Number(plugins));
    assert.equal(globalDisabled, Number(plugins));
    assert.doesNotThrow(() => window.matomoHeatmapSessionRecordingAsyncInit());
    assert.equal(globalDisabled, Number(plugins) * 2);
  }
});

for (const [name, env] of [
  ['default demo', {}],
  ['ordinary install even with collector configured', { FRIDGE_DEMO: '0', FRIDGE_ANALYTICS_SITE_ID: '6', FRIDGE_ANALYTICS_ORIGIN: origin }],
  ['ordinary install ignores malformed collector settings', { FRIDGE_DEMO: '0', FRIDGE_ANALYTICS_SITE_ID: 'secret-site-id', FRIDGE_ANALYTICS_ORIGIN: 'https://user:secret@collector.example.test/private?token=secret' }],
]) test(`${name} omits analytics configuration and external CSP origins`, async () => {
  await withServer(env, async base => {
    const response = await fetch(base + '/api/bootstrap');
    const text = await response.text();
    assert.equal(Object.hasOwn(JSON.parse(text), 'analytics'), false);
    assert.doesNotMatch(text, /collector|secret/);
    assert.equal(response.headers.get('content-security-policy'), "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  });
});
