const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const collector = 'https://collector.example.test';
const configured = { FRIDGE_ANALYTICS_SITE_ID: '6', FRIDGE_ANALYTICS_ORIGIN: collector };
function isAnalyticsRequest(value, base) {
  const url = new URL(value);
  return url.origin === collector || (url.origin === base && url.pathname === '/src/demo-analytics.js');
}

async function withServer(extra, run) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'fridge-analytics-browser-'));
  const child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), [], {
    cwd: path.resolve(__dirname, '../..'), env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: path.join(root, 'demo'),
      FRIDGE_DATA_DIR: path.join(root, 'private/fridges'), FRIDGE_UPLOAD_DIR: path.join(root, 'private/uploads'),
      BOARD_DIRECTORY_PATH: path.join(root, 'private/boards.json'), FRIDGE_SUPERADMIN_PIN: '00123456', FRIDGE_ANALYTICS_SITE_ID: '', FRIDGE_ANALYTICS_ORIGIN: '', ...extra },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let logs = ''; child.stdout.on('data', c => { logs += c; }); child.stderr.on('data', c => { logs += c; });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Analytics startup timeout: ${logs}`)), 10000);
      child.once('message', m => { clearTimeout(timer); resolve(m.port); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Analytics startup exited: ${logs}`)); });
    });
    await run(`http://127.0.0.1:${port}`);
  } finally {
    if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited; }
    await fs.rm(root, { recursive: true, force: true });
  }
}

// A test-only Matomo queue/collector contract probe, not a vendored tracker.
// Real browser executes our local loader and input handlers under the real CSP;
// every external request is intercepted, including native links/popups.
const probeScript = `(() => {
  const state = {};
  window.Matomo = { HeatmapSessionRecording: { disable() { window.analyticsRecordingDisabled = true; } } };
  window.matomoHeatmapSessionRecordingAsyncInit?.();
  window.analyticsCommands = [];
  const apply = command => {
    // Matomo consumes command arrays via shift(), including [callback].
    // A bare callback must fail here just as it does in the genuine tracker.
    window.analyticsCommands.push(command.slice ? command.slice() : command);
    const name = command.shift();
    if (typeof name === 'function') { name.call({}); return; }
    const args = command;
    state[name] = args;
    if (name !== 'trackPageView' && name !== 'trackEvent' && name !== 'trackLink') return;
    const data = new URLSearchParams({ idsite: state.setSiteId[0], url: state.setCustomUrl[0],
      action_name: state.setDocumentTitle[0], urlref: state.setReferrerUrl[0] });
    if (name === 'trackEvent') { data.set('e_c', args[0]); data.set('e_a', args[1]); }
    if (name === 'trackLink') data.set('link', args[0]);
    // Genuine Matomo reads this from raw location.href AFTER custom URL handling,
    // then invokes setCustomRequestProcessing with the completed query string.
    const install = new URL(location.href).searchParams.get('tracker_install_check');
    if (install) data.set('tracker_install_check', install);
    const request = state.setCustomRequestProcessing ? state.setCustomRequestProcessing[0](data.toString()) : data.toString();
    fetch(state.setTrackerUrl[0] + '?' + request, { mode: 'no-cors', credentials: 'omit' }).catch(() => {});
  };
  const queued = window._paq;
  window._paq = { push: apply };
  queued.forEach(apply);
})();`;
async function intercept(context, base, { blocked = false, vendorSource } = {}) {
  const requests = []; const unexpected = []; const hits = []; const collectorRequests = [];
  await context.route('**/*', async route => {
    const url = route.request().url();
    const parsed = new URL(url);
    requests.push(url);
    if (parsed.origin === base) return route.continue();
    if (url === collector + '/matomo.js') return blocked ? route.abort() : route.fulfill({ contentType: 'text/javascript', body: vendorSource || probeScript });
    if (parsed.origin === collector) {
      collectorRequests.push({ url, body: route.request().postData(), headers: route.request().headers() });
      const body = route.request().postData();
      const bulk = body?.startsWith('{') ? JSON.parse(body).requests : null;
      for (const query of bulk || [body || new URL(url).search.slice(1)]) hits.push(Object.fromEntries(new URLSearchParams(query.replace(/^\?/, ''))));
      return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*' } });
    }
    // Native curated project navigation is permitted by the app, never by tests.
    if (parsed.origin !== 'https://github.com' && parsed.origin !== 'https://fridgeshare.com') unexpected.push(url);
    return route.abort();
  });
  return { requests, unexpected, hits, collectorRequests };
}
test('analytics traffic classification uses exact origins and the local module pathname', () => {
  const base = 'http://127.0.0.1:4199';
  for (const url of [collector + '/matomo.php?event=1', base + '/src/demo-analytics.js?cache=1']) {
    expect(isAnalyticsRequest(url, base)).toBe(true);
  }
  for (const url of [collector + '.evil.test/matomo.php', 'https://collector.example.test@evil.test/matomo.php',
    'https://collector.example.test:444/matomo.php', base + '/?file=demo-analytics.js',
    base + '/src/demo-analytics.js.bak', 'https://other.test/src/demo-analytics.js']) {
    expect(isAnalyticsRequest(url, base)).toBe(false);
  }
});

test('network interception rejects lookalike project and collector origins without outbound traffic', async ({ context }) => {
  const traffic = await intercept(context, 'http://127.0.0.1:4199');
  const rejected = ['https://fridgeshare.com.evil.test/', 'https://fridgeshare.com@evil.test/',
    'http://fridgeshare.com/', 'https://fridgeshare.com:444/', 'https://github.com.evil.test/',
    collector + '.evil.test/matomo.php', 'https://collector.example.test@evil.test/matomo.php'];
  for (const url of [...rejected, 'https://fridgeshare.com/', 'https://github.com/nacho-labs-llc/fridgeshare']) {
    const page = await context.newPage();
    try { await page.goto(url).catch(() => {}); } finally { await page.close(); }
  }
  expect(traffic.unexpected).toEqual(rejected);
  expect(traffic.collectorRequests).toEqual([]);
  expect(traffic.hits).toEqual([]);
  expect(traffic.requests).toHaveLength(rejected.length + 2);
});

async function ready(page, base, suffix = '/') {
  await page.goto(base + suffix);
  await expect.poll(() => page.evaluate(() => Boolean(window.openFridge))).toBe(true);
  await expect(page.locator('.item-project-link')).toHaveCount(2);
}

test('demo tracks one sanitized page view and one trusted interaction, not polls or synthetic events', async ({ page, context }) => {
  await withServer(configured, async base => {
    const traffic = await intercept(context, base);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { Object.defineProperty(document, 'referrer', { value: 'https://ref.example.test/private-board?secret=referrer#secret' }); });
    await ready(page, base, '/?tracker_install_check=privacy-canary&secret=query&utm_campaign=secret#secret');
    await expect.poll(() => traffic.hits.length).toBe(1);
    expect(errors).toEqual([]);
    const commands = await page.evaluate(() => window.analyticsCommands);
    expect(commands.findIndex(c => c[0] === 'disableCookies')).toBeLessThan(commands.findIndex(c => c[0] === 'trackPageView'));
    expect(commands.some(c => c[0] === 'disableCampaignParameters')).toBe(true);
    expect(commands.some(c => c[0] === 'enableLinkTracking')).toBe(false);
    expect(await page.evaluate(() => typeof window.matomoHeatmapSessionRecordingAsyncInit)).toBe('function');
    expect(await page.evaluate(() => {
      window.analyticsRecordingDisabled = false;
      window.matomoHeatmapSessionRecordingAsyncInit();
      return window.analyticsRecordingDisabled;
    })).toBe(true);
    expect(traffic.hits[0]).toMatchObject({ idsite: '6', url: base + '/', urlref: 'https://ref.example.test/', action_name: 'FridgeShare public demo' });
    await page.evaluate(() => {
      document.title = 'secret-board-title';
      window.openFridge.applyRemoteState(window.openFridge.getState());
      document.querySelector('#fridge-canvas').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      document.querySelector('#add-note-button').click();
    });
    await page.getByRole('tab', { name: 'Notes', exact: true }).click();
    expect(traffic.hits).toHaveLength(1);
    await page.getByRole('button', { name: 'Add Sticky Note', exact: true }).click();
    await expect.poll(() => traffic.hits.length).toBe(2);
    await page.mouse.click(1100, 200);
    const bootstrap = await (await page.request.get(base + '/api/bootstrap')).json();
    await page.evaluate(b => { window.initDemoAnalytics(b); window.initDemoAnalytics(b); }, bootstrap);
    expect(await page.locator(`script[src="${collector}/matomo.js"]`).count()).toBe(1);
    expect(traffic.hits.filter(h => !h.e_c && !h.link)).toHaveLength(1);
    expect(traffic.hits.filter(h => h.e_c)).toHaveLength(1);
    expect(traffic.hits[1]).toMatchObject({ e_c: 'Demo', e_a: 'Interact' });
    expect(JSON.stringify(traffic.hits)).not.toMatch(/canary|tracker_install_check|secret|caption|token|generation|userId/i);
    expect(traffic.unexpected).toEqual([]);
    expect((await context.cookies()).filter(c => /_pk_|matomo/i.test(c.name))).toEqual([]);
  });
});

test('canvas pointer engagement is trusted and counted only once; exact curated links get constant labels', async ({ page, context }) => {
  await withServer(configured, async base => {
    const traffic = await intercept(context, base);
    await ready(page, base);
    await expect.poll(() => traffic.hits.length).toBe(1);
    await page.mouse.click(1100, 200);
    await page.mouse.click(1100, 220);
    await expect.poll(() => traffic.hits.filter(h => h.e_c).length).toBe(1);
    const sourceLink = page.getByRole('link', { name: /^Open project: Get the code/ });
    await sourceLink.click();
    await expect.poll(() => traffic.hits.filter(h => h.link).length).toBe(1);
    expect(traffic.hits.find(h => h.link).link).toBe('https://github.com/nacho-labs-llc/fridgeshare');
    expect(traffic.hits.some(h => h.e_c === 'Demo' && h.e_a === 'Source')).toBe(true);
    // Trusted real clicks on visitor-controlled project paths/queries are ignored.
    for (const url of ['https://github.com/private/secret?secret=caption#secret',
      'https://github.com/nacho-labs-llc/fridgeshare?secret=caption',
      'https://github.com/nacho-labs-llc/fridgeshare#secret']) {
      await page.evaluate(href => {
        window.openFridge.items.find(item => item.id === 'demo-welcome').link = href;
        window.openFridge.renderItemLinks();
      }, url);
      await page.locator('.item-project-link').first().click();
    }
    expect(traffic.hits.filter(h => h.link)).toHaveLength(1);
    expect(JSON.stringify(traffic.hits)).not.toMatch(/secret/);
    expect(traffic.unexpected).toEqual([]);
  });
});

for (const [name, env, pathname] of [
  ['disabled demo', {}, '/'],
  ['private install with configured analytics', { ...configured, FRIDGE_DEMO: '0' }, '/b/demo-board'],
]) test(`${name} loads no analytics module or tracker`, async ({ page, context }) => {
  await withServer(env, async base => {
    const traffic = await intercept(context, base);
    if (env.FRIDGE_DEMO === '0') {
      const unlocked = await page.request.post(base + '/api/auth/unlock', { data: { scope: 'instance', pin: '00123456' } });
      expect(unlocked.status()).toBe(200);
      const { session } = await unlocked.json();
      const created = await page.request.post(base + '/api/selfhost/boards', {
        headers: { 'X-Fridge-Session': session }, data: { slug: 'demo-board', title: 'private-secret-title', adminPin: '00123456', editorMode: 'open' },
      });
      expect(created.status()).toBe(201);
    }
    await page.goto(base + pathname);
    await expect.poll(() => page.evaluate(() => Boolean(window.openFridge))).toBe(true);
    await expect(page.locator('#role-indicator')).toHaveText('Editor');
    const letters = page.getByRole('tab', { name: 'Letters', exact: true });
    if (await letters.getAttribute('aria-expanded') !== 'true') await letters.click();
    await page.getByRole('button', { name: 'Add Z magnet', exact: true }).click();
    await expect.poll(async () => {
      const board = await (await page.request.get(base + '/api/boards/demo-board')).json();
      return board.items.some(item => item.label === 'Z');
    }).toBe(true);
    await page.mouse.click(1100, 200);
    expect(await page.evaluate(() => typeof window._paq)).toBe('undefined');
    expect(traffic.requests.some(url => isAnalyticsRequest(url, base))).toBe(false);
    expect(traffic.unexpected).toEqual([]);
  });
});

test('failed bootstrap never starts analytics', async ({ page, context }) => {
  await withServer(configured, async base => {
    const traffic = await intercept(context, base);
    await page.route('**/api/bootstrap?*', route => route.fulfill({ status: 503, body: '{}' }));
    await page.goto(base);
    await expect(page.locator('#toast')).toHaveText('Board could not be loaded.');
    expect(traffic.requests.some(url => isAnalyticsRequest(url, base))).toBe(false);
    expect(await page.evaluate(() => typeof window._paq)).toBe('undefined');
  });
});

// Manual read-only vendor probe: fetch the genuine public matomo.js separately
// into TMPDIR, then supply MATOMO_VENDOR_BUNDLE=/absolute/scratch/matomo.js.
// No fetch in CI, no vendored artifact, and no collector ingestion in this test.
test('genuine vendor final requests exclude raw URL canaries while trusted edits persist', async ({ page, context }) => {
  test.skip(!process.env.MATOMO_VENDOR_BUNDLE, 'Optional genuine vendor probe requires a separately fetched scratch bundle');
  const vendorSource = await fs.readFile(process.env.MATOMO_VENDOR_BUNDLE, 'utf8');
  expect(vendorSource).toContain('setCustomRequestProcessing');
  expect(vendorSource).toContain('tracker_install_check');
  await withServer(configured, async base => {
    const traffic = await intercept(context, base, { vendorSource });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { Object.defineProperty(document, 'referrer', { value: 'https://ref.example.test/private-referrer-canary?referrer-canary#referrer-canary' }); });
    const suffix = '/?tracker_install_check=privacy-canary&query=query-canary&utm_campaign=campaign-canary#hash-canary';
    await ready(page, base, suffix);
    await expect.poll(() => traffic.hits.length).toBe(1);
    expect(await page.evaluate(() => window.Matomo.getAsyncTracker().getSiteId())).toBe('6');
    expect(traffic.hits[0]).toMatchObject({ idsite: '6', rec: '1', url: base + '/', urlref: 'https://ref.example.test/', action_name: 'FridgeShare public demo' });
    expect(JSON.stringify(traffic.collectorRequests)).not.toMatch(/canary|tracker_install_check/);
    await page.evaluate(() => { document.title = 'private-title-canary'; });
    const letters = page.getByRole('tab', { name: 'Letters', exact: true });
    if (await letters.getAttribute('aria-expanded') !== 'true') await letters.click();
    await page.getByRole('button', { name: 'Add Z magnet', exact: true }).click();
    await expect.poll(async () => {
      const board = await (await page.request.get(base + '/api/boards/demo-board')).json();
      return board.items.some(item => item.label === 'Z');
    }).toBe(true);
    await expect.poll(() => traffic.hits.filter(h => h.e_a === 'Interact').length).toBe(1);
    if (await letters.getAttribute('aria-expanded') === 'true') await letters.click();
    await page.getByRole('link', { name: /^Open project: Get the code/ }).click();
    await expect.poll(() => traffic.hits.filter(h => h.link).length).toBe(1);
    expect(traffic.hits.find(h => h.link).link).toBe('https://github.com/nacho-labs-llc/fridgeshare');
    expect(traffic.hits.filter(h => h.e_a === 'Source')).toHaveLength(1);
    expect(traffic.hits).toHaveLength(4);
    expect(JSON.stringify(traffic.collectorRequests)).not.toMatch(/canary|tracker_install_check|private-referrer|private-title/);
    for (const hit of traffic.hits) {
      expect(hit).toMatchObject({ idsite: '6', url: base + '/', urlref: 'https://ref.example.test/', action_name: 'FridgeShare public demo' });
      // Core appends empty UA data after processing when browser detection is
      // disabled. Require the empty object, never actual client-hint content.
      if (hit.uadata !== undefined) expect(hit.uadata).toBe('{}');
      expect(Object.keys(hit).every(key => ['idsite', 'rec', 'apiv', 'r', 'h', 'm', 's', 'cookie', 'send_image', 'url', 'urlref', 'action_name', 'e_c', 'e_a', 'link', 'uadata'].includes(key))).toBe(true);
    }
    expect(page.url()).toBe(base + suffix); // Analytics never rewrites app history/location.
    expect(errors).toEqual([]); expect(traffic.unexpected).toEqual([]);
    expect((await context.cookies()).filter(c => /_pk_|matomo/i.test(c.name))).toEqual([]);
  });
});

test('blocked tracker cannot break actual demo editing and persistence', async ({ page, context }) => {
  await withServer(configured, async base => {
    const traffic = await intercept(context, base, { blocked: true });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await ready(page, base);
    await page.getByRole('tab', { name: 'Letters', exact: true }).click();
    await page.getByRole('button', { name: 'Add Z magnet', exact: true }).click();
    await expect.poll(async () => {
      const board = await (await page.request.get(base + '/api/boards/demo-board')).json();
      return board.items.some(item => item.label === 'Z');
    }).toBe(true);
    expect(traffic.hits).toEqual([]); expect(errors).toEqual([]); expect(traffic.unexpected).toEqual([]);
  });
});
