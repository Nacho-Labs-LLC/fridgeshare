const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const dir = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-tray-e2e-${process.pid}`);
const styles = ['classic', 'corner-chip', 'paint-shelf', 'pill-fan', 'toybox', 'caddy', 'dock'];
const viewports = [[320, 568], [390, 844], [844, 390], [768, 1024], [1024, 768], [1440, 900]];
let child, base, session;
test.use({ hasTouch: true, reducedMotion: 'reduce', actionTimeout: 5_000 });
test.beforeAll(async ({ request }) => {
  await fs.rm(dir, { recursive: true, force: true });
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), {
    env: { ...process.env, FRIDGE_DATA_DIR: dir, BOARD_DIRECTORY_PATH: path.join(dir, 'boards.json'), FRIDGE_UPLOAD_DIR: path.join(dir, 'uploads'), FRIDGE_SUPERADMIN_PIN: '00123456', FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_IDLE_MS: '300000', FRIDGE_DEMO: '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  base = await new Promise((resolve, reject) => {
    child.once('message', m => resolve(`http://127.0.0.1:${m.port}`));
    child.once('exit', code => reject(new Error(`Fixture exited ${code}`)));
  });
  const unlocked = await request.post(`${base}/api/auth/unlock`, { data: { scope: 'instance', pin: '00123456' } });
  session = (await unlocked.json()).session;
});
test.afterAll(async () => {
  if (child && child.exitCode === null) { const exit = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exit; }
  await fs.rm(dir, { recursive: true, force: true });
});
async function create(request, slug) {
  const r = await request.post(`${base}/api/selfhost/boards`, { headers: { 'X-Fridge-Session': session }, data: { slug, title: slug, adminPin: '00001234', editorMode: 'open' } });
  expect(r.ok()).toBeTruthy();
}
async function openAppearance(page) {
  await page.locator('#appearance-button').click();
  await expect(page.locator('#appearance-dialog')).toBeVisible();
}
async function chooseStyle(page, style) {
  await openAppearance(page);
  await page.locator(`#tray-style-selector [data-tray-style="${style}"]`).click();
  await expect(page.locator(`#tray-style-selector [data-tray-style="${style}"]`)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(page.locator('#appearance-dialog')).not.toBeVisible();
}
async function inViewport(locator, width, height, min = 44) {
  const boxes = await locator.evaluateAll(nodes => nodes.map(n => { const r = n.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }));
  for (const b of boxes) {
    expect(b.x).toBeGreaterThanOrEqual(-1); expect(b.y).toBeGreaterThanOrEqual(-1);
    expect(b.x + b.w).toBeLessThanOrEqual(width + 1); expect(b.y + b.h).toBeLessThanOrEqual(height + 1);
    expect(b.w).toBeGreaterThanOrEqual(min); expect(b.h).toBeGreaterThanOrEqual(min);
  }
}
for (const style of styles) for (const [width, height] of viewports) {
  test(`${style} usable at ${width}x${height}`, async ({ page, request }) => {
    test.setTimeout(20_000);
    const slug = `tray-${style}-${width}`; await create(request, slug);
    await page.setViewportSize({ width, height });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${base}/b/${slug}`);
    await page.waitForFunction(() => window.openFridge);
    await chooseStyle(page, style);
    await expect(page.locator('.kit-tray__tab')).toHaveCount(5);
    await expect(page.locator('.tray-tab-icon[aria-hidden="true"] svg')).toHaveCount(5);
    await inViewport(page.locator('.kit-tray__tab'), width, height);
    await expect(page.locator('.kit-tray__bar #tray-toggle')).toHaveCount(0);
    await expect(page.locator('.kit-tray__body #tray-toggle')).toHaveAccessibleName('Close tray');
    await inViewport(page.locator('#tray-toggle'), width, height);
    await inViewport(page.locator('#appearance-button'), width, height);
    await page.getByRole('tab', { name: 'Letters', exact: true }).tap();
    const before = await page.evaluate(() => window.openFridge.items.length);
    await expect(page.locator('#kit-tray')).toHaveClass(/is-collapsed/);
    await expect(page.locator('#tray-toggle')).toBeHidden();
    await page.getByRole('tab', { name: 'Letters', exact: true }).tap();
    await expect(page.getByRole('tab', { name: 'Letters', exact: true })).toHaveAttribute('aria-expanded','true');
    await page.getByRole('button', { name: 'Add Z magnet', exact: true }).tap();
    await page.getByRole('button', { name: 'Add Z magnet', exact: true }).tap();
    expect(await page.evaluate(() => window.openFridge.items.length)).toBe(before + 2);
    await expect(page.locator('#kit-tray')).not.toHaveClass(/is-collapsed/);
    const letter = await page.getByRole('button', { name: 'Add Z magnet', exact: true }).boundingBox();
    expect(letter.width).toBeGreaterThanOrEqual(width >= 700 && height >= 600 ? 56 : 44);
    expect(letter.height).toBeGreaterThanOrEqual(width >= 700 && height >= 600 ? 56 : 44);
    await page.getByRole('tab', { name: 'Notes', exact: true }).tap();
    await page.locator('#add-note-button').tap();
    await page.locator('textarea.note-edit-overlay').fill('A little room to play');
    await page.getByRole('button', { name: 'Done', exact: true }).tap();
    expect(await page.evaluate(() => window.openFridge.items.some(i => i.text === 'A little room to play'))).toBe(true);
    await page.getByRole('tab', { name: 'Boards', exact: true }).tap();
    await page.locator('#add-board-button').tap();
    expect(await page.evaluate(() => window.openFridge.items.at(-1).type)).toBe('dryEraseBoard');
    await page.getByRole('tab', { name: 'Emoji', exact: true }).tap();
    await page.locator('#emoji-grid button').last().tap();
    await page.getByRole('tab', { name: 'Photos', exact: true }).tap();
    const photosBefore = await page.evaluate(() => window.openFridge.items.length);
    await page.locator('#photo-file').setInputFiles(path.join(__dirname, '../../apps/selfhost/demo-assets/cat.jpg'));
    await expect.poll(() => page.evaluate(() => window.openFridge.items.length)).toBe(photosBefore + 1);
    await page.locator('#tray-toggle').tap();
    await expect(page.getByRole('tab', { name: 'Photos', exact: true })).toBeFocused();
    await expect(page.locator('#kit-tray')).toHaveClass(/is-collapsed/);
    await expect(page.locator('.kit-tray__body')).not.toBeVisible();
    await page.getByRole('tab', { name: 'Letters', exact: true }).tap();
    await expect(page.locator('#kit-tray')).not.toHaveClass(/is-collapsed/);
    if (width === 390 || width === 1024) await page.screenshot({ path: path.join(process.env.TMPDIR || os.tmpdir(), `fridge-tray-${style}-${width}.png`) });
    expect(errors).toEqual([]);
  });
}
test('selection is device-local, validates legacy values, preserves board and tray state, restores focus', async ({ page, request }) => {
  await create(request, 'tray-persistence');
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('invalid-tray-checked')) {
      localStorage.setItem('fridgeshare:tray-style', 'not-a-style');
      sessionStorage.setItem('invalid-tray-checked', 'yes');
    }
  });
  await page.goto(`${base}/b/tray-persistence`); await page.waitForFunction(() => window.openFridge);
  expect(await page.evaluate(() => window.openFridge.currentTrayStyle)).toBe('classic');
  await page.getByRole('tab', { name: 'Notes', exact: true }).click();
  await page.locator('#tray-toggle').click();
  await page.getByRole('tab',{name:'Notes',exact:true}).press('Home');
  await expect(page.locator('#kit-tray')).not.toHaveClass(/is-collapsed/);
  await page.getByRole('tab',{name:'Letters',exact:true}).press('Home');
  await expect(page.locator('#kit-tray')).not.toHaveClass(/is-collapsed/);
  await page.getByRole('tab',{name:'Notes',exact:true}).click();
  await page.locator('#tray-toggle').click();
  const before = await page.evaluate(() => JSON.stringify({ board: window.openFridge.getState(), camera: window.openFridge.camera }));
  for (const style of styles) {
    await chooseStyle(page, style);
    expect(await page.evaluate(() => JSON.stringify({ board: window.openFridge.getState(), camera: window.openFridge.camera }))).toBe(before);
    await expect(page.locator('#kit-tray')).toHaveClass(/is-collapsed/);
    await expect(page.getByRole('tab', { name: 'Notes', exact: true })).toHaveAttribute('aria-selected', 'true');
    expect(await page.locator('#appearance-button').evaluate(e => e === document.activeElement)).toBe(true);
  }
  await page.reload(); await page.waitForFunction(() => window.openFridge);
  expect(await page.evaluate(() => window.openFridge.currentTrayStyle)).toBe('dock');
});
test('appearance remains available to editors; shared surface requires admin and persists independently', async ({ page, request }) => {
  await create(request, 'tray-access'); await page.goto(`${base}/b/tray-access`); await page.waitForFunction(() => window.openFridge);
  await openAppearance(page);
  await expect(page.locator('#tray-style-selector button')).toHaveCount(7);
  await expect(page.locator('#surface-theme-selector')).not.toBeVisible();
  await expect(page.locator('#import-button')).not.toBeVisible();
  await expect(page.locator('#reset-button')).not.toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByLabel('8-digit PIN', { exact: true }).fill('00001234');
  await page.getByRole('button', { name: 'Confirm unlock' }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
  await openAppearance(page); await expect(page.locator('#surface-theme-selector')).toBeVisible();
  await page.locator('#surface-theme-selector button[data-theme="retro-mint"]').click();
  await page.locator('#tray-style-selector [data-tray-style="dock"]').click();
  await page.keyboard.press('Escape');
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  expect((await (await request.get(`${base}/api/boards/tray-access`)).json()).theme).toBe('retro-mint');
  await page.reload(); await page.waitForFunction(() => window.openFridge);
  expect(await page.evaluate(() => window.openFridge.currentTrayStyle)).toBe('dock');
  expect(await page.evaluate(() => window.openFridge.currentSurfaceTheme)).toBe('retro-mint');
});
