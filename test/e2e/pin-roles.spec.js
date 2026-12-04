const { test, expect } = require('@playwright/test');
test.use({viewport:{width:1024,height:768},hasTouch:true});
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const dir = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-pin-e2e-${process.pid}`);
process.env.FRIDGE_DATA_DIR = dir;
process.env.BOARD_DIRECTORY_PATH = path.join(dir, 'boards.json');
process.env.FRIDGE_UPLOAD_DIR = path.join(dir, 'uploads');
process.env.FRIDGE_SUPERADMIN_PIN = '00123456';
process.env.FRIDGE_TEST_CONFIG = '1';
process.env.FRIDGE_TEST_IDLE_MS = '1800';
const {fork}=require('node:child_process');
let base, child;
test.beforeAll(async () => {
  await fs.rm(dir, {recursive:true, force:true});
  child=fork(path.join(__dirname,'../runtime/api-fixture.cjs'),{env:{...process.env,FRIDGE_DEMO:'0'},stdio:['ignore','pipe','pipe','ipc']});
  base=await new Promise((resolve,reject)=>{child.once('message',m=>resolve(`http://127.0.0.1:${m.port}`));child.once('exit',code=>reject(new Error(`Server exited ${code}`)));});
});
test.afterAll(async () => {if(child && child.exitCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;} await fs.rm(dir, {recursive:true, force:true}); });
async function create(request, slug, editorMode='pin') {
  const unlocked = await request.post(`${base}/api/auth/unlock`, {data:{scope:'instance', pin:'00123456'}});
  expect(unlocked.ok()).toBeTruthy();
  const {session} = await unlocked.json();
  const response = await request.post(`${base}/api/selfhost/boards`, {headers:{'X-Fridge-Session':session}, data:{slug, title:slug, adminPin:'00001234', editorMode, ...(editorMode==='pin' ? {editorPin:'00005678'} : {})}});
  expect(response.ok()).toBeTruthy();
}
async function unlock(page, role='admin', pin='00001234') {
  await page.getByRole('button', {name:'Unlock', exact:true}).click();
  await page.getByLabel('Unlock role').selectOption(role);
  const input = page.getByLabel('8-digit PIN', {exact:true});
  await expect(input).toHaveAttribute('inputmode', 'numeric');
  await expect(input).toHaveAttribute('type','password');
  await input.fill(pin);
  await page.getByRole('button', {name:'Confirm unlock'}).click();
}
test('manual leading-zero PIN unlock, sign out and reload never retain elevation', async ({page,request}) => {
  await create(request,'pin-manual');
  await page.goto(`${base}/b/pin-manual`);
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await unlock(page);
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
  await expect(page.getByLabel('8-digit PIN',{exact:true})).toHaveValue('');
  expect(await page.evaluate(() => JSON.stringify({...localStorage,...sessionStorage}))).not.toContain('00001234');
  await page.getByRole('button',{name:'Sign out',exact:true}).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await unlock(page,'editor','00005678');
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await page.reload();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await unlock(page,'instance','00123456');
  await expect(page.locator('#role-indicator')).toHaveText('Superadmin');
});
test('LAN HTTP without randomUUID can load, edit and save an open board', async ({page,request}) => {
  await create(request,'pin-lan-http','open');
  await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', {value:undefined}));
  await page.goto(`${base}/b/pin-lan-http`);
  await expect.poll(() => page.evaluate(() => Boolean(window.openFridge))).toBe(true);
  await page.getByRole('button',{name:'Add Z magnet',exact:true}).click();
  await expect.poll(async () => {
    const response = await request.get(`${base}/api/boards/pin-lan-http`);
    return (await response.json()).items.some(item => item.label === 'Z');
  }).toBe(true);
});

test('open boards stay editor after idle expiry; polling does not renew admin', async ({page,request}) => {
  await create(request,'pin-idle','open');
  await page.goto(`${base}/b/pin-idle`);
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await unlock(page);
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
  await expect(page.locator('#role-indicator')).toHaveText('Editor',{timeout:8000});
});
test('protected board idle expiry returns to viewer', async ({page,request}) => {
  await create(request,'pin-expiry');
  await page.goto(`${base}/b/pin-expiry`); await unlock(page);
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
  await expect(page.locator('#role-indicator')).toHaveText('Viewer',{timeout:8000});
});
test('settings change editor policy, revoke access and allow leading-zero PIN rotation', async ({page,request}) => {
  await create(request,'pin-settings','open');
  await page.goto(`${base}/b/pin-settings`); await unlock(page);
  await page.getByRole('button',{name:'Board settings',exact:true}).click();
  await page.getByLabel('Editor access',{exact:true}).selectOption('pin');
  await page.getByLabel('New editor PIN',{exact:true}).fill('00009999');
  await page.getByRole('button',{name:'Save board settings',exact:true}).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await unlock(page,'editor','00009999');
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await expect(page.getByRole('button',{name:'Board settings',exact:true})).toBeHidden();
  await page.getByRole('button',{name:'Sign out',exact:true}).click();
  await unlock(page);
  await page.getByRole('button',{name:'Board settings',exact:true}).click();
  await page.getByLabel('Current admin PIN',{exact:true}).fill('00001234');
  await page.getByLabel('New admin PIN',{exact:true}).fill('00004321');
  await page.getByRole('button',{name:'Change admin PIN',exact:true}).click();
  await expect(page.locator('#role-indicator')).toHaveText('Viewer');
  await unlock(page,'admin','00004321');
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
});
test('real input renews access but passive polling does not', async ({page,request}) => {
  await create(request,'pin-activity');
  await page.goto(`${base}/b/pin-activity`);await unlock(page);
  let activities=0; page.on('request',r=>{if(r.url().endsWith('/api/auth/activity')) activities++;});
  for(let i=0;i<5;i++) { await page.waitForTimeout(650); await page.keyboard.press('ArrowRight'); }
  await expect(page.locator('#role-indicator')).toHaveText('Admin');
  expect(activities).toBeGreaterThan(1);
  await expect(page.locator('#role-indicator')).toHaveText('Viewer',{timeout:6000});
});
test('invalid PIN remains masked, short inputs do not submit, Escape clears and restores focus', async ({page,request}) => {
  await create(request,'pin-invalid'); await page.goto(`${base}/b/pin-invalid`);
  await page.getByRole('button',{name:'Unlock',exact:true}).click();
  const input=page.getByLabel('8-digit PIN',{exact:true});
  await input.fill('123'); await page.getByRole('button',{name:'Confirm unlock'}).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await input.fill('11111111'); await page.getByRole('button',{name:'Confirm unlock'}).click();
  await expect(page.locator('#pin-error')).not.toBeEmpty();
  await expect(input).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByRole('button',{name:'Unlock',exact:true})).toBeFocused();
});

test('admin can lock notes; editors can read but not drag or edit locked notes', async ({page,request}) => {
  await create(request,'pin-lock','open');
  await page.goto(`${base}/b/pin-lock`); await unlock(page);
  await page.getByRole('tab',{name:'Notes',exact:true}).click();
  await page.getByRole('button',{name:'Add Sticky Note',exact:true}).click();
  await page.locator('textarea.note-edit-overlay').fill('Locked information');
  await page.locator('textarea.note-edit-overlay').press('Escape');
  await page.getByRole('button',{name:'Board settings',exact:true}).click();
  await page.getByRole('button',{name:'Lock item: Locked information'}).click();
  await expect(page.getByRole('button',{name:'Unlock item: Locked information'})).toBeVisible();
  await page.getByRole('button',{name:'Close settings'}).click();
  await expect.poll(() => page.evaluate(() => window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  await page.getByRole('button',{name:'Sign out',exact:true}).click();
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await expect.poll(() => page.evaluate(() => {
    const note = window.openFridge.items.find(i=>i.text==='Locked information');
    return note?.locked === true && Number.isFinite(note.x) && Number.isFinite(note.y);
  })).toBe(true);
  const before = await page.evaluate(() => { const f=window.openFridge, n=f.items.find(i=>i.text==='Locked information'), p=f.worldToViewport(n); return {id:n.id,x:n.x,y:n.y,screen:p}; });
  const persisted = (await (await request.get(`${base}/api/boards/pin-lock`)).json()).items.find(i=>i.id===before.id);
  expect({x:before.x,y:before.y}).toEqual({x:persisted.x,y:persisted.y});
  await page.mouse.move(before.screen.x,before.screen.y); await page.mouse.down(); await page.mouse.move(before.screen.x+100,before.screen.y+50,{steps:5}); await page.mouse.up();
  expect(await page.evaluate(id => { const n=window.openFridge.items.find(i=>i.id===id);return {x:n.x,y:n.y}; },before.id)).toEqual({x:before.x,y:before.y});
  await page.mouse.dblclick(before.screen.x,before.screen.y);
  await expect(page.locator('textarea.note-edit-overlay')).toHaveCount(0);
  const pencil = await page.evaluate(id => { const f=window.openFridge,n=f.items.find(i=>i.id===id),l={x:n.width/2-14,y:-n.height/2+14},c=Math.cos(n.rotation),s=Math.sin(n.rotation),p=f.worldToViewport({x:n.x+l.x*c-l.y*s,y:n.y+l.x*s+l.y*c}); return p; },before.id);
  await page.mouse.click(pencil.x,pencil.y);
  await expect(page.locator('textarea.note-edit-overlay')).toHaveCount(0);
  await page.getByRole('button',{name:'Add Sticky Note',exact:true}).click();
  await expect(page.locator('textarea.note-edit-overlay')).toBeVisible();
});
