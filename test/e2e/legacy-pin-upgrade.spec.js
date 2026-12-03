const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const { FileBoardStore } = require('../../apps/selfhost/file-board-store');
let root, child, base;
test.beforeAll(async () => {
  root = await fs.mkdtemp(path.join(process.env.TMPDIR || os.tmpdir(), 'legacy-pin-browser-'));
  const store = new FileBoardStore({ dataDir: path.join(root, 'fridges') });
  await store.write('legacy-board', { version: 1, id: 'legacy-board', title: 'Legacy family fridge', theme: 'black', revision: 3, items: [{ id: 'locked-note', type: 'note', text: 'Keep this note', x: 100, y: 100, width: 200, height: 200, locked: true }], changes: [], editToken: 'obsolete-token' });
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), { env: { ...process.env, FRIDGE_DEMO: '0', FRIDGE_DATA_DIR: path.join(root, 'fridges'), BOARD_DIRECTORY_PATH: path.join(root, 'boards.json'), FRIDGE_UPLOAD_DIR: path.join(root, 'uploads'), FRIDGE_SUPERADMIN_PIN: '00123456' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  base = await new Promise((resolve, reject) => { child.once('message', m => resolve(`http://127.0.0.1:${m.port}`)); child.once('exit', code => reject(new Error(`Fixture exited ${code}`))); });
});
test.afterAll(async () => {
  if (child && child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited; }
  if (root) await fs.rm(root, { recursive: true, force: true });
});
async function unlock(page, pin, role) {
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  if (role) await page.getByLabel('Unlock role').selectOption(role);
  await page.getByLabel('8-digit PIN', { exact: true }).fill(pin);
  await page.getByRole('button', { name: 'Confirm unlock', exact: true }).click();
}
test('owner upgrades legacy board in place, then admin provisions editor PIN through existing settings', async ({ page, request }) => {
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base + '/');
  await expect(page.locator('.legacy-pin-setup')).toHaveCount(0);
  await unlock(page, '00123456');
  const row = page.locator('.board-row').filter({ hasText: 'Legacy family fridge' });
  const input = row.getByLabel('Initial board admin PIN', { exact: true });
  await expect(input).toBeVisible();
  await expect(input).toHaveAttribute('type', 'password');
  await expect(input).toHaveAttribute('inputmode', 'numeric');
  await expect(input).toHaveAttribute('maxlength', '8');
  await input.fill('00001234');
  await page.waitForTimeout(1200); // Passive directory refresh must not erase a PIN in progress.
  await expect(input).toHaveValue('00001234');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('.legacy-pin-setup')).toHaveCount(0);
  await unlock(page, '00123456');
  await expect(input).toHaveValue('');
  await input.fill('00001234');
  await row.getByRole('button', { name: 'Set initial admin PIN', exact: true }).click();
  await expect(row.locator('.legacy-pin-setup')).toHaveCount(0);
  await expect(page.locator('#directory-status')).toContainText('Admin PIN configured');
  expect(page.url()).not.toContain('00001234');
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('00001234');
  await row.getByRole('link', { name: 'Open /b/legacy-board', exact: true }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await unlock(page, '00001234', 'admin');
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
  await page.getByRole('button', { name: 'Board settings', exact: true }).click();
  await page.getByLabel('Editor access', { exact: true }).selectOption('pin');
  await page.getByLabel('New editor PIN', { exact: true }).fill('00005678');
  await page.getByRole('button', { name: 'Save board settings', exact: true }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await unlock(page, '00005678', 'editor');
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  const board = await (await request.get(base + '/api/boards/legacy-board')).json();
  expect(board.title).toBe('Legacy family fridge');
  expect(board.theme).toBe('black');
  expect(board.items.find(item => item.id === 'locked-note')).toMatchObject({ text: 'Keep this note', locked: true });
  expect(errors).toEqual([]);
});
