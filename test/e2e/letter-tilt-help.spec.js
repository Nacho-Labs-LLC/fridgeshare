const { test, expect } = require('@playwright/test');
test.use({ viewport: { width: 1100, height: 800 }, hasTouch: true });
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const dir = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-tilt-help-e2e-${process.pid}`);
process.env.FRIDGE_DATA_DIR = dir;
process.env.BOARD_DIRECTORY_PATH = path.join(dir, 'boards.json');
process.env.FRIDGE_UPLOAD_DIR = path.join(dir, 'uploads');
process.env.FRIDGE_SUPERADMIN_PIN = '00123456';
process.env.FRIDGE_TEST_CONFIG = '1';
const { fork } = require('node:child_process');
let base, child;

test.beforeAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), { env: { ...process.env, FRIDGE_DEMO: '0', FRIDGE_TEST_IDLE_MS: '300000' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  base = await new Promise((resolve, reject) => { child.once('message', (m) => resolve(`http://127.0.0.1:${m.port}`)); child.once('exit', (code) => reject(new Error(`Server exited ${code}`))); });
});
test.afterAll(async () => {
  if (child && child.exitCode === null) { const exited = new Promise((r) => child.once('exit', r)); child.kill(); await exited; }
  await fs.rm(dir, { recursive: true, force: true });
});

async function create(request, slug) {
  const unlocked = await request.post(`${base}/api/auth/unlock`, { data: { scope: 'instance', pin: '00123456' } });
  const { session } = await unlocked.json();
  const response = await request.post(`${base}/api/selfhost/boards`, { headers: { 'X-Fridge-Session': session }, data: { slug, title: slug, adminPin: '00001234', editorMode: 'pin', editorPin: '00005678' } });
  expect(response.ok()).toBeTruthy();
}
async function unlock(page) {
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByLabel('8-digit PIN', { exact: true }).fill('00001234');
  await page.getByRole('button', { name: 'Confirm unlock' }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
}
const settled = (page) => expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
const tilt = (page) => page.getByRole('group', { name: 'Letter tilt' });
const server = (page, slug, id) => page.evaluate(async ({ s, i }) => (await (await fetch(`/api/boards/${s}`)).json()).items.find((n) => n.id === i), { s: slug, i: id });
// Add a letter through the real tray button, return its id.
async function addLetter(page, letter = 'A') {
  const before = await page.evaluate(() => window.openFridge.items.map((i) => i.id));
  await page.getByRole('button', { name: `Add ${letter} magnet` }).click();
  return page.evaluate((ids) => window.openFridge.items.find((i) => !ids.includes(i.id)).id, before);
}
async function addPhoto(page) {
  await page.getByRole('tab',{name:'Photos',exact:true}).click();
  const before=await page.evaluate(()=>window.openFridge.items.map(i=>i.id));
  await page.locator('#photo-file').setInputFiles({name:'pixel.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==','base64')});
  const added=()=>page.evaluate(ids=>window.openFridge.items.find(i=>!ids.includes(i.id))?.id,before);
  await expect.poll(added).toBeTruthy();
  return added();
}
const centre = (page, id) => page.evaluate((i) => {
  const f = window.openFridge; const it = f.items.find((n) => n.id === i); const p = f.worldToViewport(it); const r = f.canvas.getBoundingClientRect();
  return { x: r.left + p.x, y: r.top + p.y };
}, id);
const field = (page, id, key) => page.evaluate(({ i, k }) => window.openFridge.items.find((n) => n.id === i)[k], { i: id, k: key });
async function flick(page, id, dx, dy) {
  const c = await centre(page, id);
  await page.mouse.move(c.x, c.y); await page.mouse.down();
  await page.mouse.move(c.x + dx / 3, c.y + dy / 3, { steps: 2 }); await page.mouse.move(c.x + dx, c.y + dy, { steps: 2 });
  await page.mouse.up();
}

test('new letters have small upright random tilts with no toggle, ignoring the retired Straight preference', async ({ page, request }) => {
  await create(request, 'tilt-main');
  await page.addInitScript(() => localStorage.setItem('fridgeshare:letter-tilt', 'straight'));
  await page.goto(`${base}/b/tilt-main`); await unlock(page);
  await expect(tilt(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Straight', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Playful', exact: true })).toHaveCount(0);
  const rotations = [];
  for (const random of [0, 0.25, 0.75, 0.999]) {
    await page.evaluate(value => { Math.random = () => value; }, random);
    const id = await addLetter(page, String.fromCharCode(65 + rotations.length));
    const angle = await field(page, id, 'rotation');
    expect(Math.abs(angle)).toBeLessThanOrEqual(0.11);
    rotations.push(angle);
  }
  expect(rotations[0]).toBeLessThan(0);
  expect(rotations.at(-1)).toBeGreaterThan(0);
  expect(new Set(rotations).size).toBe(4);
});

test('holding an unlocked letter and wheeling rotates both ways without panning; release and reload keep the angle', async ({ page, request }) => {
  await create(request, 'tilt-playful');
  await page.goto(`${base}/b/tilt-playful`); await unlock(page);
  const id = await addLetter(page, 'D');
  await settled(page);
  const initial = await field(page, id, 'rotation');
  const camera = await page.evaluate(() => ({...window.openFridge.camera}));
  const c = await centre(page, id);
  await page.mouse.move(c.x, c.y); await page.mouse.down();
  await page.mouse.wheel(0, 720);
  await expect.poll(() => field(page, id, 'rotation')).toBeCloseTo(initial + 2.16, 4);
  expect(await page.evaluate(() => window.openFridge.camera)).toEqual(camera);
  await page.mouse.wheel(0, -1440);
  await expect.poll(() => field(page, id, 'rotation')).toBeCloseTo(initial - 2.16, 4);
  // Several complete turns must wrap safely rather than being clamped by storage.
  await page.mouse.wheel(0, 12000);
  const expected = ((initial - 2.16 + 36 + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  await expect.poll(() => field(page, id, 'rotation')).toBeCloseTo(expected, 4);
  await page.mouse.move(c.x + 60, c.y + 20, {steps:4});
  await page.mouse.up();
  await page.waitForTimeout(400);
  expect(await field(page, id, 'rotation')).toBeCloseTo(expected, 4);
  expect(await field(page, id, 'angularVelocity')).toBe(0);
  await settled(page);
  expect((await server(page, 'tilt-playful', id)).rotation).toBeCloseTo(expected, 4);
  await page.reload();
  await unlock(page);
  expect(await field(page, id, 'rotation')).toBeCloseTo(expected, 4);
  const after = await centre(page, id);
  await page.mouse.move(after.x, after.y);
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(150);
  expect(await field(page, id, 'rotation')).toBeCloseTo(expected, 4);
});

for (const type of ['emoji','polaroid']) {
test(`${type} uses hold-wheel rotation and preserves its chosen angle after dragging and reload`, async ({ page, request }) => {
  const slug=`${type}-rotation`;
  await create(request, slug);
  await page.goto(`${base}/b/${slug}`); await unlock(page);
  let id;
  if (type==='polaroid') id=await addPhoto(page);
  else {
    await page.getByRole('tab', {name:'Emoji',exact:true}).click();
    await page.locator('.emoji-grid button').first().click();
    id=await page.evaluate(() => window.openFridge.items.find(i => i.type === 'emoji').id);
  }
  await settled(page);
  const initial = await field(page,id,'rotation');
  expect(Math.abs(initial)).toBeLessThanOrEqual(0.11);
  const camera = await page.evaluate(() => ({...window.openFridge.camera}));
  const c = await centre(page,id);
  await page.mouse.move(c.x,c.y); await page.mouse.down(); await page.mouse.wheel(0,720);
  await expect.poll(() => field(page,id,'rotation')).toBeCloseTo(initial+2.16,4);
  await page.mouse.wheel(0,-1440);
  await expect.poll(() => field(page,id,'rotation')).toBeCloseTo(initial-2.16,4);
  await page.mouse.wheel(0,12000);
  const expected=((initial-2.16+36+Math.PI)%(2*Math.PI)+2*Math.PI)%(2*Math.PI)-Math.PI;
  await expect.poll(()=>field(page,id,'rotation')).toBeCloseTo(expected,4);
  expect(await page.evaluate(() => window.openFridge.camera)).toEqual(camera);
  await page.mouse.move(c.x+80,c.y+20,{steps:4}); await page.mouse.up();
  await page.waitForTimeout(400);
  expect(await field(page,id,'rotation')).toBeCloseTo(expected,4);
  expect(await field(page,id,'angularVelocity')).toBe(0);
  await settled(page);
  expect((await server(page,slug,id)).rotation).toBeCloseTo(expected,4);
  await page.reload(); await unlock(page);
  expect(await field(page,id,'rotation')).toBeCloseTo(expected,4);
});
}

test('a quick second touch on another emoji or empty canvas never grabs or changes either magnet', async ({page,request}) => {
  await create(request,'emoji-multitouch');
  await page.goto(`${base}/b/emoji-multitouch`); await unlock(page);
  await page.getByRole('tab',{name:'Emoji',exact:true}).click();
  await page.locator('.emoji-grid button').nth(0).click();
  await page.locator('.emoji-grid button').nth(1).click();
  const ids = await page.evaluate(() => {
    const f=window.openFridge,c=f.getVisibleWorldCenter();
    f.items.forEach((n,i)=>{
      n.x=c.x+(i===0?-140:140); n.y=c.y;
      f.recordLocalOp({type:'item.update',id:n.id,patch:{x:n.x,y:n.y}});
    });
    return f.items.map(n=>n.id);
  });
  await settled(page);
  const a=await centre(page,ids[0]),b=await centre(page,ids[1]);
  const before=await page.evaluate(()=>window.openFridge.getState());
  const session=await page.context().newCDPSession(page);
  try {
    for (const second of [b,{x:40,y:300}]) {
      const first={id:1,x:a.x,y:a.y};
      await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[first]});
      await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[first,{id:2,x:second.x,y:second.y}]});
      expect(await page.evaluate(()=>window.openFridge.items.some(n=>n.isDragging))).toBe(false);
      expect(await field(page,ids[1],'isDragging')).toBe(false);
      await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[{id:2,x:second.x,y:second.y}]});
      expect(await page.evaluate(()=>window.openFridge.items.some(n=>n.isDragging))).toBe(false);
      await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      expect(await page.evaluate(()=>({active:window.openFridge.activeItem,pointer:window.openFridge.activeRotationPointerId,dragging:window.openFridge.items.some(n=>n.isDragging),panning:window.openFridge.activePan}))).toEqual({active:null,pointer:null,dragging:false,panning:null});
      expect(await page.evaluate(()=>window.openFridge.getState())).toEqual(before);
    }
  } finally { await session.detach(); }
});

const deleteCentre = (page, id) => page.evaluate(i => {
  const f = window.openFridge, n = f.items.find(x => x.id === i);
  const x = -n.width / 2 - 18, y = -n.height / 2 + 13;
  const v = f.worldToViewport({x:n.x+x*Math.cos(n.rotation)-y*Math.sin(n.rotation),y:n.y+x*Math.sin(n.rotation)+y*Math.cos(n.rotation)});
  const r = f.canvas.getBoundingClientRect();
  return {x:r.left+v.x,y:r.top+v.y};
}, id);

test('all five item types reveal an external delete on hover, keep it reachable across the gap, and save deletion', async ({page,request}) => {
  await create(request,'hover-delete');
  await page.goto(`${base}/b/hover-delete`); await unlock(page);
  await page.locator('#tray-toggle').click();
  for (const type of ['alphabet','emoji','note','dryEraseBoard','polaroid']) {
    const tab = {alphabet:'Letters',emoji:'Emoji',note:'Notes',dryEraseBoard:'Boards',polaroid:'Photos'}[type];
    await page.getByRole('tab',{name:tab,exact:true}).click();
    if (type === 'alphabet') await page.getByRole('button',{name:'Add A magnet',exact:true}).click();
    if (type === 'emoji') await page.locator('.emoji-grid button').first().click();
    if (type === 'note') { await page.locator('#add-note-button').click(); await page.locator('textarea.note-edit-overlay').press('Escape'); }
    if (type === 'dryEraseBoard') await page.locator('#add-board-button').click();
    if (type === 'polaroid') await page.locator('#photo-file').setInputFiles({name:'pixel.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==','base64')});
    await expect.poll(() => page.evaluate(t => window.openFridge.items.find(i=>i.type===t)?.id,type)).toBeTruthy();
    const id = await page.evaluate(t => window.openFridge.items.find(i=>i.type===t).id,type);
    await settled(page);
    let del = await deleteCentre(page,id);
    await page.mouse.click(del.x,del.y); // Hidden button has no invisible hit target.
    expect(await page.evaluate(i=>window.openFridge.items.some(n=>n.id===i),id)).toBe(true);
    const c = await centre(page,id);
    await page.mouse.move(c.x,c.y);
    await expect.poll(()=>field(page,id,'isHovered')).toBe(true);
    del = await deleteCentre(page,id);
    await page.mouse.move(del.x,del.y,{steps:40});
    expect(await field(page,id,'isHovered')).toBe(true);
    await page.mouse.click(del.x,del.y);
    await expect.poll(()=>page.evaluate(i=>window.openFridge.items.some(n=>n.id===i),id)).toBe(false);
    await settled(page);
    expect(await server(page,'hover-delete',id)).toBeUndefined();
  }
});

test('touch reveals delete on first tap, dismisses it on an empty tap, and deletes only on its revealed button', async ({page,request}) => {
  await create(request,'touch-delete');
  await page.goto(`${base}/b/touch-delete`); await unlock(page);
  const id = await addLetter(page,'G');
  const c = await centre(page,id);
  await page.touchscreen.tap(c.x,c.y);
  await expect(page.locator('#touch-item-actions')).toBeVisible();
  await expect(page.getByRole('button',{name:'Delete item',exact:true})).toBeVisible();
  await page.touchscreen.tap(40,300);
  await expect(page.locator('#touch-item-actions')).toBeHidden();
  await page.touchscreen.tap(c.x,c.y);
  await page.getByRole('button',{name:'Delete item',exact:true}).tap();
  await expect.poll(()=>page.evaluate(i=>window.openFridge.items.some(n=>n.id===i),id)).toBe(false);
  await settled(page);
  expect(await server(page,'touch-delete',id)).toBeUndefined();
});

for (const type of ['alphabet','polaroid']) {
test(`retired tilt storage is never needed; locked and viewer ${type} items cannot be wheel-rotated`, async ({ page, request }) => {
  const slug=`tilt-viewer-${type}`;
  await create(request, slug);
  await page.addInitScript(() => {
    const get = Storage.prototype.getItem; const set = Storage.prototype.setItem;
    Storage.prototype.getItem = function (k) { if (/tilt/i.test(k)) throw new Error('blocked'); return get.call(this, k); };
    Storage.prototype.setItem = function (k, v) { if (/tilt/i.test(k)) throw new Error('blocked'); return set.call(this, k, v); };
  });
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/b/${slug}`); await unlock(page);
  await expect(tilt(page)).toHaveCount(0);
  const id = type==='polaroid' ? await addPhoto(page) : await addLetter(page, 'F');
  expect(Math.abs(await field(page, id, 'rotation'))).toBeLessThanOrEqual(0.11);
  await page.evaluate(i => { const f = window.openFridge; f.setItemLocked(f.items.find(n => n.id === i), true); }, id);
  await settled(page);
  const rotation = await field(page, id, 'rotation');
  let point = await centre(page, id);
  await page.mouse.move(point.x, point.y); await page.mouse.down(); await page.mouse.wheel(0, 720); await page.mouse.up();
  expect(await field(page, id, 'rotation')).toBe(rotation);
  await page.evaluate(i => { const f = window.openFridge; f.setItemLocked(f.items.find(n => n.id === i), false); }, id);
  await settled(page);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  const before = await page.evaluate((i) => { const n = window.openFridge.items.find((x) => x.id === i); return { x: n.x, y: n.y, r: n.rotation }; }, id);
  point = await centre(page, id);
  await page.mouse.move(point.x, point.y); await page.mouse.down(); await page.mouse.wheel(0, 720); await page.mouse.up();
  await flick(page, id, 120, 40);
  expect(await page.evaluate((i) => { const n = window.openFridge.items.find((x) => x.id === i); return { x: n.x, y: n.y, r: n.rotation }; }, id)).toEqual(before);
  expect(errors).toEqual([]);
});
}

test('Help legend: hidden by default, accessible toggle, Escape restores focus, truthful content, works for viewers and never mutates', async ({ page, request }) => {
  await create(request, 'help-board');
  await page.goto(`${base}/b/help-board`);
  const button = page.getByRole('button', { name: /How to use/i });
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  const panelId = await button.getAttribute('aria-controls');
  expect(panelId).toBeTruthy();
  await expect(page.locator(`#${panelId}`)).toBeHidden();

  const writes = [];
  page.on('request', (r) => { if (['PATCH', 'PUT', 'POST'].includes(r.method()) && r.url().includes('/api/boards/')) writes.push(r.url()); });
  const revision = await page.evaluate(() => window.openFridge.lastSeenRevision);
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  const panel = page.locator(`#${panelId}`);
  await expect(panel).toBeVisible();
  for (const text of [/drag/i, /pencil/i, /Done/, /Esc/, /120.{1,3}400/, /100.{1,3}400/, /arrow/i, /Shift/, /double-click.*caption/i, /locked/i, /random upright/i, /hold.*mouse wheel/i]) await expect(panel).toContainText(text);
  await expect(panel).not.toContainText(/Straight|Playful/);
  await expect(panel).toContainText(/pinch/i);
  await expect(panel).toContainText(/tap/i);
  await expect(panel).not.toContainText(/Delete key/i);
  // Panel fits the viewport and scrolls when needed, without covering the board's edit area.
  const box = await panel.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.y + box.height).toBeLessThanOrEqual(800);

  await page.keyboard.press('Escape');
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toBeHidden();
  await expect(button).toBeFocused();
  // Mouse path too.
  await button.click(); await expect(panel).toBeVisible(); await button.click(); await expect(panel).toBeHidden();
  expect(writes).toEqual([]);
  expect(await page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  expect(await page.evaluate(() => window.openFridge.lastSeenRevision)).toBe(revision);
});

test('Escape handling stays scoped: typing Escape in a note editor still closes only the editor, help stays closed', async ({ page, request }) => {
  await create(request, 'help-editor');
  await page.goto(`${base}/b/help-editor`); await unlock(page);
  await page.getByRole('tab', { name: 'Notes' }).click();
  await page.getByRole('button', { name: 'Add Sticky Note' }).click();
  await page.locator('textarea.note-edit-overlay').fill('typing keeps working');
  await page.locator('textarea.note-edit-overlay').press('Escape');
  await expect(page.locator('textarea.note-edit-overlay')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /How to use/i })).toHaveAttribute('aria-expanded', 'false');
});
