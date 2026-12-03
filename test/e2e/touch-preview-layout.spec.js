const { test, expect } = require('@playwright/test');
const { fork } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

// Real demo backend, isolated from LAN previews and their saved boards.
test.use({ hasTouch: true });
const dir = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-touch-layout-${process.pid}`);
let child, base;
test.beforeAll(async () => {
  child = fork(path.join(__dirname, '../runtime/api-fixture.cjs'), {
    env: { ...process.env, FRIDGE_DEMO: '1', FRIDGE_DEMO_DATA_DIR: dir,
      FRIDGE_TEST_CONFIG: '1', FRIDGE_TEST_RESET_MS: '300000' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  base = await new Promise((resolve, reject) => {
    child.once('message', m => resolve(`http://127.0.0.1:${m.port}`));
    child.once('exit', code => reject(new Error(`Demo fixture exited ${code}`)));
  });
});
test.afterAll(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill(); await exited;
  }
  await fs.rm(dir, { recursive: true, force: true });
});
async function open(page) {
  await page.goto(base);
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await page.waitForFunction(() => window.openFridge?.demoViewInitialized &&
    window.openFridge.items.filter(i => i.type === 'polaroid').every(i => i.image.complete && i.image.naturalWidth));
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}
async function center(page, id) {
  return page.evaluate(id => {
    const f = window.openFridge, item = f.items.find(i => i.id === id);
    const p = f.worldToViewport(item), r = f.canvas.getBoundingClientRect();
    return { x: p.x + r.left, y: p.y + r.top };
  }, id);
}
async function targets(page, locator) {
  for (const target of await locator.all()) {
    const box = await target.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(await target.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })).toBe(true);
  }
}
for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 },
  { width: 768, height: 1024 }, { width: 1024, height: 768 }]) {
  const compact = viewport.width <= 650 || viewport.height <= 500;
  test(`demo touch centers and deliberate project navigation at ${viewport.width}x${viewport.height}`, async ({ page, context, request }, info) => {
    await page.setViewportSize(viewport);
    const writes = [], popups = [];
    page.on('request', r => { if (['POST', 'PATCH', 'DELETE'].includes(r.method())) writes.push(r.url()); });
    page.on('popup', p => popups.push(p));
    const before = await (await request.get(`${base}/api/boards/demo-board`)).json();
    // The exact visible centers must receive actual input, not a synthetic handler
    // call or an early elementFromPoint probe before fixed links have rendered.
    const features = [
      ['demo-photo-cat', ['Edit caption', 'Rotate item', 'Delete item']],
      ['demo-photo-dog', ['Edit caption', 'Rotate item', 'Delete item']],
      ['demo-edit-me', ['Edit note', 'Delete item']],
      ['demo-whiteboard', ['Draw', 'Delete item']],
      ['demo-pizza', ['Rotate item', 'Delete item']],
      ['demo-heading-0', []], // Accepted heading is locked, not a visitor letter.
    ];
    for (const [id, actions] of features) {
      await open(page);
      const p = await center(page, id);
      await page.touchscreen.tap(p.x, p.y);
      await expect.poll(() => page.evaluate(() => window.openFridge.touch.selected?.id)).toBe(id);
      const toolbar = page.locator('#touch-item-actions');
      await expect(toolbar.locator('button')).toHaveText(actions);
      await expect(toolbar.locator('a')).toHaveCount(0);
      await targets(page, toolbar.locator('button'));
      expect(await page.evaluate(() => !window.openFridge.editingNote && !window.openFridge.drawingBoard)).toBe(true);
      expect(popups).toHaveLength(0);
      if (viewport.height <= 500) {
        expect(await page.evaluate(() => {
          const f = window.openFridge, r = f.canvas.getBoundingClientRect();
          return f.items.every(item => {
            const p = f.worldToViewport(item);
            return document.elementFromPoint(r.left + p.x, r.top + p.y) === f.canvas;
          });
        })).toBe(true);
      }
      if (id === 'demo-photo-cat') {
        const file = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-touch-layout-${viewport.width}x${viewport.height}.png`);
        await page.screenshot({ path: file });
        await info.attach('selected-cat-layout', { path: file, contentType: 'image/png' });
      }
    }
    await open(page);
    await expect(page.locator('.item-project-link')).toHaveCount(compact ? 0 : 2);
    // Allow the real browser to open links, but never visit a live external site.
    const outgoing = [];
    await context.route('https://**/*', route => {
      outgoing.push(route.request().url()); return route.abort();
    });
    for (const id of ['demo-welcome', 'demo-project']) {
      await open(page);
      const p = await center(page, id);
      await page.touchscreen.tap(p.x, p.y);
      await expect.poll(() => page.evaluate(() => window.openFridge.touch.selected?.id)).toBe(id);
      const toolbar = page.locator('#touch-item-actions');
      await expect(toolbar.locator('button')).toHaveCount(0); // Locked is not editable.
      // An ordinary unchanged poll must not invalidate read-only navigation.
      await page.evaluate(() => window.openFridge.touch.inspectState(window.openFridge.getState()));
      await expect.poll(() => page.evaluate(() => window.openFridge.touch.selected?.id)).toBe(id);
      const url = await page.evaluate(id => window.openFridge.items.find(i => i.id === id).link, id);
      const link = compact ? toolbar.getByRole('link') : page.getByRole('link', { name: id === 'demo-welcome' ? /^Open project: Public demo/ : /^Open project: Get the code/ });
      await expect(link).toHaveAttribute('href', url);
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      await targets(page, link);
      if (id === 'demo-project') {
        const file = path.join(process.env.TMPDIR || os.tmpdir(), `fridge-project-action-${viewport.width}x${viewport.height}.png`);
        await page.screenshot({ path: file });
        await info.attach('project-navigation-layout', { path: file, contentType: 'image/png' });
      }
      const opened = page.waitForEvent('popup');
      await link.tap();
      const popup = await opened;
      await expect.poll(() => outgoing.includes(url) || outgoing.includes(`${url}/`)).toBe(true);
      await popup.close();
      expect(await page.evaluate(() => !window.openFridge.editingNote && !window.openFridge.drawingBoard)).toBe(true);
    }
    // Also preserve the deliberate click path for compact non-touch users.
    if (compact) {
      await open(page);
      const p = await center(page, 'demo-project');
      await page.mouse.click(p.x, p.y);
      await expect(page.locator('#touch-item-actions a')).toBeVisible();
      await expect(page.locator('#touch-item-actions button')).toHaveCount(0);
    }
    expect(popups).toHaveLength(2);
    expect(writes).toEqual([]);
    const after = await (await request.get(`${base}/api/boards/demo-board`)).json();
    expect(after.items).toEqual(before.items);
  });
}

test('mobile native pinch and pan make the accepted locked source readable without editing it', async ({page,context,request}, info) => {
  await page.setViewportSize({width:390,height:844});
  await open(page);
  const before = await (await request.get(`${base}/api/boards/demo-board`)).json();
  const initial = await page.evaluate(()=>window.openFridge.camera.scale);
  const cdp = await context.newCDPSession(page);
  const send = async(type,touchPoints)=>{
    await cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  };
  try {
    await send('touchStart',[{id:1,x:155,y:400},{id:2,x:235,y:400}]);
    for(let i=1;i<=12;i++) await send('touchMove',[{id:1,x:155-i*5,y:400},{id:2,x:235+i*5,y:400}]);
    await send('touchEnd',[]);
    expect(await page.evaluate(()=>window.openFridge.camera.scale)).toBeGreaterThan(initial*2);
    expect(await page.evaluate(()=>window.openFridge.camera.scale)).toBeGreaterThanOrEqual(1);
    const source = await center(page,'demo-project');
    const start = await page.evaluate(()=>{
      const f=window.openFridge,r=f.canvas.getBoundingClientRect();
      for(let y=260;y<550;y+=30) for(let x=100;x<280;x+=30) {
        const w=f.viewportToWorld({x:x-r.left,y:y-r.top});
        if(document.elementFromPoint(x,y)===f.canvas && !f.items.some(i=>i.contains(w))) return {x,y};
      }
    });
    expect(start).toBeTruthy();
    const delta={x:195-source.x,y:300-source.y};
    await send('touchStart',[{id:1,...start}]);
    for(let i=1;i<=16;i++) await send('touchMove',[{id:1,x:start.x+delta.x*i/16,y:start.y+delta.y*i/16}]);
    await send('touchEnd',[]);
    const p=await center(page,'demo-project');
    expect(p.x).toBeGreaterThan(70);expect(p.x).toBeLessThan(320);
    expect(p.y).toBeGreaterThan(180);expect(p.y).toBeLessThan(500);
    await page.touchscreen.tap(p.x,p.y);
    await expect(page.locator('#touch-item-actions button')).toHaveCount(0);
    const link=page.locator('#touch-item-actions a');
    await expect(link).toHaveAttribute('href','https://github.com/nacho-labs-llc/fridgeshare');
    await targets(page,link);
    await info.attach('native-pinch-readable-source',{body:await page.screenshot(),contentType:'image/png'});
    const after=await (await request.get(`${base}/api/boards/demo-board`)).json();
    expect(after.items).toEqual(before.items);
  } finally {await send('touchCancel',[]).catch(()=>{});await cdp.detach();}
});
