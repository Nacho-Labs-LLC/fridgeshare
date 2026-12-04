const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const dir = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-touch-demo-${process.pid}`);
let child, base;
test.use({ viewport: { width: 1100, height: 800 }, hasTouch: true });
test.beforeAll(async () => {
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), { env: { ...process.env,
    FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: dir, FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_RESET_MS: '10000' }, stdio: ['ignore','pipe','pipe','ipc'] });
  base = await new Promise((resolve, reject) => { child.once('message', m => resolve(`http://127.0.0.1:${m.port}`)); child.once('exit', c => reject(new Error(`Demo exited ${c}`))); });
});
test.afterAll(async () => {
  if (child && child.exitCode === null) { const done = new Promise(r => child.once('exit', r)); child.kill(); await done; }
  await fs.rm(dir, { recursive: true, force: true });
});
const center = (page, id) => page.evaluate(id => {
  const f = window.openFridge, p = f.worldToViewport(f.items.find(i => i.id === id)), r = f.canvas.getBoundingClientRect();
  return { x: r.left + p.x, y: r.top + p.y };
}, id);
const actions = page => page.locator('#touch-item-actions');
async function addLetter(page, label) {
  const tab = page.getByRole('tab', { name: 'Letters', exact: true });
  if (await tab.getAttribute('aria-selected') !== 'true' || await page.locator('#kit-tray').evaluate(e => e.classList.contains('is-collapsed'))) await tab.click();
  await page.getByRole('button', { name: `Add ${label} magnet`, exact: true }).click();
  await expect.poll(() => page.evaluate(label => window.openFridge.items.find(i => i.label === label && !i.locked)?.id, label)).toBeTruthy();
  const id = await page.evaluate(label => window.openFridge.items.find(i => i.label === label && !i.locked).id, label);
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  await tab.click(); await page.waitForTimeout(250);
  return id;
}
test('actual demo timer resets generation during held twist; no resurrection/writes; fresh hold recovers', async ({ page, request }) => {
  const read = async endpoint => { const r = await request.get(`${base}${endpoint}`); expect(r.ok()).toBeTruthy(); return r.json(); };
  await page.goto(base); await expect(page.locator('#role-indicator')).toHaveText('Editor');
  const old = (await read('/api/bootstrap')).generation;
  const id = await addLetter(page, 'Z');
  await expect.poll(async () => (await read('/api/boards/demo-board')).items.some(i => i.id === id)).toBe(true);
  const initial = await page.evaluate(id => window.openFridge.items.find(i => i.id === id).rotation, id), p = await center(page, id);
  const seen = []; page.on('request', r => { if (['PATCH','PUT','DELETE'].includes(r.method()) && /\/api\/boards\//.test(r.url())) seen.push(r.method()); });
  const cdp = await page.context().newCDPSession(page);
  const flush = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const dispatch = async (type, touchPoints) => { await cdp.send('Input.dispatchTouchEvent', {type,touchPoints}); await flush(); };
  try {
    await dispatch('touchStart', [{id:1,...p}]); await page.waitForTimeout(460);
    await expect(actions(page)).toHaveAttribute('aria-label', /Rotation ready/);
    await dispatch('touchStart', [{id:1,...p},{id:2,x:p.x+90,y:p.y}]);
    await dispatch('touchMove', [{id:1,...p},{id:2,x:p.x+50,y:p.y+70}]);
    expect(await page.evaluate(id => window.openFridge.items.find(i => i.id === id).rotation, id)).not.toBe(initial);
    await expect.poll(async () => (await read('/api/bootstrap')).generation, {timeout:15000}).not.toBe(old);
    // Undefined during navigation is not a new generation: wait for the real
    // replacement application's bootstrap, not merely destruction of the old one.
    await expect.poll(async () => { try { return await page.evaluate(old => { const generation = window.openFridge?.persistence.generation; return Boolean(generation) && generation !== old; }, old); } catch { return false; } }, {timeout:10000}).toBe(true);
    await expect(page.locator('#role-indicator')).toHaveText('Editor');
    await expect.poll(() => page.evaluate(() => Boolean(window.openFridge?.touch))).toBe(true);
    await dispatch('touchEnd', []); await page.waitForTimeout(500);
    const reset = await read('/api/boards/demo-board');
    expect(reset.items.some(i => i.id === id)).toBe(false);
    expect(await page.evaluate(id => window.openFridge.items.some(i => i.id === id), id)).toBe(false);
    expect(seen).toEqual([]);
    expect(await page.evaluate(() => ({contacts:window.openFridge.touch.contacts.size, timer:window.openFridge.touch.holdTimer ?? null, gesture:window.openFridge.touch.gesture}))).toEqual({contacts:0,timer:null,gesture:null});
    const fresh = await addLetter(page, 'Q'), q = await center(page, fresh);
    expect(await page.evaluate(q => document.elementFromPoint(q.x, q.y)?.id, q)).toBe('fridge-canvas');
    await dispatch('touchStart', [{id:3,...q}]); await page.waitForTimeout(460);
    await expect(actions(page)).toHaveAttribute('aria-label', /Rotation ready/);
    await dispatch('touchStart', [{id:3,...q},{id:4,x:q.x+90,y:q.y}]);
    await dispatch('touchMove', [{id:3,...q},{id:4,x:q.x+40,y:q.y+70}]);
    const rotation = await page.evaluate(id => window.openFridge.items.find(i => i.id === id).rotation, fresh);
    await dispatch('touchEnd', []);
    await expect.poll(async () => (await read('/api/boards/demo-board')).items.find(i => i.id === fresh)?.rotation).toBeCloseTo(rotation, 3);
    expect((await read('/api/boards/demo-board')).items.some(i => i.id === id)).toBe(false);
  } finally { await cdp.send('Input.dispatchTouchEvent', {type:'touchCancel',touchPoints:[]}).catch(() => {}); await cdp.detach(); }
});
