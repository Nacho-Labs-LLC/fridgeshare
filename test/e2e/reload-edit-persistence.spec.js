const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('same-tab reload saves new edits and unchanged operation replay remains idempotent', async ({ page }) => {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'reload-edit-browser-'));
  const child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), [], {
    cwd: path.resolve(__dirname, '../..'),
    env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: path.join(root, 'demo'),
      FRIDGE_DATA_DIR: path.join(root, 'private/fridges'), FRIDGE_UPLOAD_DIR: path.join(root, 'private/uploads'),
      BOARD_DIRECTORY_PATH: path.join(root, 'private/boards.json'), FRIDGE_ANALYTICS_SITE_ID: '', FRIDGE_ANALYTICS_ORIGIN: '' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Reload fixture startup timeout: ${logs}`)), 10000);
      child.once('message', message => { clearTimeout(timer); resolve(message.port); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Reload fixture exited: ${logs}`)); });
    });
    const base = `http://127.0.0.1:${port}`;
    const errors = [], patches = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.method() === 'PATCH') patches.push(request); });
    async function ready() {
      await expect.poll(() => page.evaluate(() => Boolean(window.openFridge && window.openFridge.lastSeenRevision !== null))).toBe(true);
      expect(await page.evaluate(() => window.openFridge.canEdit)).toBe(true); // Actual demo bootstrap grants editor access.
    }
    async function board() {
      const response = await page.request.get(base + '/api/boards/demo-board');
      expect(response.ok()).toBe(true);
      return response.json();
    }
    async function add(label) {
      await page.getByRole('tab', { name: 'Letters', exact: true }).click();
      const response = page.waitForResponse(r => r.request().method() === 'PATCH');
      await page.getByRole('button', { name: `Add ${label} magnet`, exact: true }).click();
      expect((await response).ok()).toBe(true);
      await expect.poll(() => page.evaluate(() => window.openFridge.hasPendingLocalSave)).toBe(false);
    }
    await page.goto(base);
    await ready();
    const initial = await board();
    const count = (state, label) => state.items.filter(item => item.label === label).length;
    await add('Z');
    expect(count(await board(), 'Z')).toBe(count(initial, 'Z') + 1);
    const clientId = await page.evaluate(() => window.openFridge.clientId);
    await page.reload();
    await ready();
    expect(await page.evaluate(() => window.openFridge.clientId)).toBe(clientId);
    await add('Q');
    const saved = await board();
    expect(count(saved, 'Q'), 'successful save response must persist the new post-reload edit').toBe(count(initial, 'Q') + 1);
    expect(count(saved, 'Z')).toBe(count(initial, 'Z') + 1);
    expect(patches).toHaveLength(2);
    expect(patches[1].postDataJSON().opId).not.toBe(patches[0].postDataJSON().opId);
    const replay = await page.request.patch(patches[1].url(), { headers: await patches[1].allHeaders(), data: patches[1].postDataJSON() });
    expect(replay.ok()).toBe(true);
    const replayed = await board();
    expect(replayed.revision).toBe(saved.revision);
    expect(replayed.items).toEqual(saved.items);
    await page.reload();
    await ready();
    expect(await page.evaluate(() => window.openFridge.items.filter(item => item.label === 'Q').length)).toBe(count(initial, 'Q') + 1);
    expect(errors).toEqual([]);
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});
