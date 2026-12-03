const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

async function fixture(page) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crowded-browser-'));
  const child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), [], {
    cwd: path.resolve(__dirname, '../..'),
    env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: path.join(root, 'demo'),
      FRIDGE_DATA_DIR: path.join(root, 'private/fridges'), FRIDGE_UPLOAD_DIR: path.join(root, 'private/uploads'),
      BOARD_DIRECTORY_PATH: path.join(root, 'private/boards.json'), FRIDGE_WRITE_RATE_LIMIT: '10000',
      FRIDGE_ANALYTICS_SITE_ID: '', FRIDGE_ANALYTICS_ORIGIN: '' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  async function close() {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill(); await exited;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Fixture timeout: ${logs}`)), 10000);
      child.once('message', message => { clearTimeout(timer); resolve(message.port); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Fixture exited: ${logs}`)); });
    });
    const base = `http://127.0.0.1:${port}`;
    await page.goto(base);
    await expect.poll(() => page.evaluate(() => window.openFridge?.lastSeenRevision)).not.toBeNull();
    await expect.poll(() => page.evaluate(() => Boolean(window.openFridge?.canEdit))).toBe(true);
    // Stop automatic polling only on this disposable test client; all reads and writes remain real HTTP.
    await page.evaluate(() => { clearInterval(window.openFridge.syncTimer); });
    return { close, async board() { return (await page.request.get(base + '/api/boards/demo-board')).json(); } };
  } catch (error) { await close(); throw error; }
}

async function addLetter(page, letter) {
  const button = page.getByRole('button', { name: `Add ${letter} magnet`, exact: true });
  if (!await button.isVisible()) await page.getByRole('tab', { name: 'Letters', exact: true }).click();
  await button.click();
}

test('crowded real HTTP queue batches and UI capacity survive reload', async ({ page }) => {
  const f = await fixture(page);
  const errors = [], patches = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.method() === 'PATCH') patches.push(request.postDataJSON()); });
  try {
    await addLetter(page, 'Z');
    await page.evaluate(() => window.openFridge.flushPatchOps());
    await expect.poll(() => page.evaluate(() => window.openFridge.hasPendingLocalSave)).toBe(false);
    const id = await page.evaluate(() => window.openFridge.items.find(i => i.label === 'Z').id);
    await page.evaluate(async id => {
      const c = window.openFridge;
      for (let i = 0; i < 205; i++) c.recordLocalOp({ type: 'item.update', id, patch: { rotation: i / 1000 } });
      await c.flushPatchOps();
      const remaining = 199 - c.items.length;
      for (let i = 0; i < remaining; i++) c.addEmojiSticker('🙂');
      await c.flushPatchOps();
    }, id);
    await addLetter(page, 'Q');
    await page.evaluate(() => window.openFridge.flushPatchOps());
    expect((await f.board()).items).toHaveLength(200);
    await addLetter(page, 'X');
    await expect(page.locator('#toast')).toContainText('full');
    expect(await page.evaluate(() => window.openFridge.items.length)).toBe(200);
    expect(patches.every(p => p.ops.length <= 100)).toBe(true);
    expect(patches.some(p => p.ops.length === 100)).toBe(true);
    const saved = await f.board();
    expect(saved.items.find(i => i.id === id).rotation).toBeCloseTo(0.204);
    await page.reload();
    await expect.poll(() => page.evaluate(() => window.openFridge?.items.length)).toBe(200);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('capacity race rejection recovers after an open note draft without losing unrelated edits', async ({ page }) => {
  const f = await fixture(page);
  try {
    await page.evaluate(async () => {
      const c = window.openFridge;
      for (let i = c.items.length; i < 199; i++) c.addEmojiSticker('🙂');
      await c.flushPatchOps();
      // Another client fills the final slot between this client's last read and write.
      const other = new window.FridgeStorage.BoardPersistence({ boardId: 'demo-board', generation: c.persistence.generation });
      await other.saveOps({ baseRevision: c.lastSeenRevision, clientId: 'other-client', opId: 'other-final-slot', ops: [{ type: 'item.add',
        item: { id: 'remote-final-slot', type: 'emoji', x: 0, y: 0, width: 72, height: 72, rotation: 0, emoji: '🙂' } }] });
      const note = c.items.find(i => i.type === 'note' && !i.locked);
      c.enterNoteEditMode(note);
      window.crowdedDraftId = note.id;
    });
    await addLetter(page, 'Q');
    await page.evaluate(async () => {
      const c = window.openFridge, note = c.items.find(i => i.id === window.crowdedDraftId);
      note.text = 'unrelated later edit';
      c.recordLocalOp({ type: 'item.update', id: note.id, patch: { text: note.text } });
      await c.flushPatchOps();
    });
    await expect(page.locator('#toast')).toContainText('not saved');
    await page.evaluate(async () => {
      const c = window.openFridge;
      c.exitNoteEditMode();
      await c.flushPatchOps();
      await c.pollRemoteState();
    });
    const disk = await f.board();
    const local = await page.evaluate(() => window.openFridge.items.map(i => i.id).sort());
    expect(local).toEqual(disk.items.map(i => i.id).sort());
    expect(disk.items.find(i => i.id === 'remote-final-slot')).toBeTruthy();
    expect(disk.items.find(i => i.text === 'unrelated later edit')).toBeTruthy();
    expect(await page.evaluate(() => window.openFridge.pendingPatchBatch)).toBeNull();
  } finally { await f.close(); }
});
