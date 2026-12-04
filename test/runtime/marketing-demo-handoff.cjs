// Cross-repository smoke check. Run after building the marketing site:
// node test/runtime/marketing-demo-handoff.cjs /absolute/marketing/dist [https://demo.host]
// The HTTPS destination is routed to a REAL disposable demo backend, not mocked HTML/API data.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');
const { chromium, expect } = require('@playwright/test');
const sharp = require('sharp');

(async () => {
  assert.ok(process.argv[2], 'Pass the built marketing dist directory.');
  const dist = path.resolve(process.argv[2]);
  const demoOrigin = new URL(process.argv[3] || 'https://demo.fridgeshare.com').origin;
  assert.equal(new URL(demoOrigin).protocol, 'https:');
  const dir = await fs.mkdtemp(path.join(process.env.TMPDIR, 'fridge-marketing-handoff-'));
  let child, staticServer, browser;
  try {
    child = fork(path.join(__dirname, 'api-fixture.cjs'), {
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const backend = await new Promise((resolve, reject) => {
      child.once('message', ({ port }) => resolve(`http://127.0.0.1:${port}`));
      child.once('error', reject); child.once('exit', code => reject(new Error(`Demo fixture exited ${code}`)));
    });
    staticServer = http.createServer(async (request, response) => {
      try {
        const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
        const file = path.resolve(dist, '.' + (pathname === '/' ? '/index.html' : pathname));
        if (!file.startsWith(dist + path.sep)) { response.writeHead(403); response.end(); return; }
        const bytes = await fs.readFile(file);
        const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png' }[path.extname(file)] || 'application/octet-stream';
        response.writeHead(200, { 'Content-Type': type }); response.end(bytes);
      } catch { response.writeHead(404); response.end(); }
    });
    await new Promise(resolve => staticServer.listen(0, '127.0.0.1', resolve));
    const marketing = `http://127.0.0.1:${staticServer.address().port}`;
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const results = [];
    const photo = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#63a68c' } }).png().toBuffer();
    for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
      for (const region of ['header', '#top']) {
        const context = await browser.newContext({ viewport });
        try {
          await context.route(demoOrigin + '/**', async route => {
            const url = new URL(route.request().url());
            const response = await route.fetch({ url: backend + url.pathname + url.search });
            await route.fulfill({ response });
          });
          const page = await context.newPage();
          const errors = []; page.on('pageerror', error => errors.push(error.message));
          await page.goto(marketing);
          await page.evaluate(() => document.fonts.ready);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          const navigationBounds = await page.locator('header nav a:visible').evaluateAll(nodes => nodes.map(node => ({ left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right, height: node.getBoundingClientRect().height })));
          assert.ok(navigationBounds.every(rect => rect.left >= 0 && rect.right <= viewport.width && rect.height >= 44), JSON.stringify({ viewport, navigationBounds }));
          if (region === '#top') {
            await page.locator('#top').scrollIntoViewIfNeeded();
            await page.screenshot({ path: path.join(process.env.TMPDIR, `fridge-marketing-handoff-${viewport.width}.png`) });
          }
          const cta = page.locator(region).getByRole('link', { name: /Try the live demo/ });
          await expect(cta).toHaveCount(1);
          await cta.click();
          await expect(page).toHaveURL(demoOrigin + '/');
          await expect(page.locator('#fridge-canvas')).toBeVisible();
          await expect(page.locator('#role-indicator')).toHaveText('Editor');
          await expect(page.locator('#demo-notice')).toContainText('No private uploads');
          assert.equal(context.pages().length, 1);
          assert.equal(await page.evaluate(() => window.openFridge.access.capabilities.manageInstance), false);
          const before = await (await fetch(backend + '/api/boards/demo-board')).json();
          await page.getByRole('tab', { name: 'Letters', exact: true }).click();
          await page.getByRole('button', { name: 'Add Z magnet', exact: true }).click();
          await expect.poll(async () => {
            const saved = await (await fetch(backend + '/api/boards/demo-board')).json();
            return saved.items.filter(item => item.label === 'Z').length;
          }).toBe(before.items.filter(item => item.label === 'Z').length + 1);
          if (region === '#top') {
            const oldPhotoCount = (await (await fetch(backend + '/api/boards/demo-board')).json()).items.filter(item => item.type === 'polaroid').length;
            await page.getByRole('tab', { name: 'Photos', exact: true }).click();
            await page.locator('#photo-file').setInputFiles({ name: 'handoff-test.png', mimeType: 'image/png', buffer: photo });
            await expect.poll(async () => {
              const saved = await (await fetch(backend + '/api/boards/demo-board')).json();
              return saved.items.filter(item => item.type === 'polaroid').length;
            }).toBe(oldPhotoCount + 1);
            await page.screenshot({ path: path.join(process.env.TMPDIR, `fridge-demo-handoff-${viewport.width}.png`) });
          }
          assert.deepEqual(errors, []);
          results.push({ viewport, cta: region, actualDemoLoaded: true, persistedMagnet: true, sanitizedUpload: region === '#top', sameTab: true, pageErrors: errors });
        } finally { await context.close(); }
      }
    }
    console.log(JSON.stringify({ publicDnsOrTlsVerified: false, localRoutingToRealBackend: true, journeys: results }, null, 2));
  } finally {
    if (browser) await browser.close();
    if (staticServer) { staticServer.closeAllConnections(); await new Promise(resolve => staticServer.close(resolve)); }
    if (child && child.exitCode === null) {
      const done = new Promise(resolve => child.once('exit', resolve)); child.kill(); await done;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
