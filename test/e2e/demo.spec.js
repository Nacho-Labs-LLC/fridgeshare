const {test,expect}=require('@playwright/test');
const {fork}=require('node:child_process');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const dir=path.join(process.env.TMPDIR || os.tmpdir(),`fridge-demo-browser-${process.pid}`);
let child,base;
test.beforeAll(async()=>{
  await fs.rm(dir,{recursive:true,force:true});
  child=fork(path.join(__dirname,'../runtime/api-fixture.cjs'),{env:{...process.env,FRIDGE_DEMO:'1',FRIDGE_DEMO_DATA_DIR:dir,FRIDGE_TEST_CONFIG:'1',FRIDGE_TEST_RESET_MS:'10000'},stdio:['ignore','pipe','pipe','ipc']});
  base=await new Promise((resolve,reject)=>{child.once('message',m=>resolve(`http://127.0.0.1:${m.port}`));child.once('exit',code=>reject(new Error(`Demo exited ${code}`)));});
});
test.afterAll(async()=>{if(child && child.exitCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}await fs.rm(dir,{recursive:true,force:true});});
test('root uses real canvas, safe project links, editable visitor tools and a minimal reset notice',async({page})=>{
  await page.goto(base);
  await expect(page.locator('#fridge-canvas')).toBeVisible();
  await expect(page.locator('#demo-notice')).toContainText(/reset/i);
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  await expect(page.getByRole('button',{name:'Unlock',exact:true})).toBeHidden();
  await expect(page.locator('.item-project-link').first()).toHaveAttribute('href',/^https:\/\//);
  await expect.poll(()=>page.evaluate(()=>window.openFridge.items.filter(i=>i.type==='polaroid').every(i=>i.image.complete && i.image.naturalWidth>0))).toBe(true);
  await page.getByRole('tab',{name:'Letters',exact:true}).click();
  await page.getByRole('button',{name:'Add Z magnet',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.openFridge.hasUnsavedLocalChanges)).toBe(false);
  expect(await page.evaluate(()=>window.openFridge.items.some(i=>i.label==='Z'))).toBe(true);
});
test('demo reset rejects delayed old-generation writes without replay or overwrite confirmation',async({page,request})=>{
  await page.goto(base);
  await expect(page.locator('#role-indicator')).toHaveText('Editor');
  const old=(await (await request.get(`${base}/api/bootstrap`)).json()).generation;
  await page.evaluate(()=>window.clearInterval(window.openFridge.syncTimer));
  let held;
  await page.route('**/api/boards/demo-board',async route=>{
    if(route.request().method()==='PATCH' && !held){held=route;return;}
    await route.continue();
  });
  let dialogs=0;page.on('dialog',async dialog=>{dialogs++;await dialog.dismiss();});
  await page.getByRole('tab',{name:'Letters',exact:true}).click();
  await page.getByRole('button',{name:'Add Q magnet',exact:true}).click();
  await expect.poll(()=>Boolean(held)).toBe(true);
  await expect.poll(async()=> (await (await request.get(`${base}/api/bootstrap`)).json()).generation,{timeout:15000}).not.toBe(old);
  // Resume the actual request against the reset backend, not a fabricated response.
  const response=await held.fetch();
  expect(response.status()).toBe(409);
  expect((await response.json()).code).toBe('DEMO_RESET');
  await held.fulfill({response});
  await expect.poll(async()=> { try { return await page.evaluate(fallback=>window.openFridge?.persistence.generation || fallback, old); } catch { return old; } },{timeout:10000}).not.toBe(old);
  await expect.poll(()=>page.evaluate(()=>window.openFridge?.items.some(i=>i.label==='Q'))).toBe(false);
  expect(dialogs).toBe(0);
  const board=await (await request.get(`${base}/api/boards/demo-board`)).json();
  expect(board.items.some(i=>i.label==='Q')).toBe(false);
});

for (const viewport of [{width:768,height:1024},{width:1024,height:768},{width:1440,height:900}]) {
  test(`demo seed and links clear controls and each other at ${viewport.width}x${viewport.height}`,async({page},testInfo)=>{
    await page.setViewportSize(viewport);
    await page.goto(base);
    await expect(page.locator('.item-project-link')).toHaveCount(2);
    await page.evaluate(()=>document.fonts.ready);
    const geometry = await page.evaluate(()=>{
      const fridge=window.openFridge;
      const rect=fridge.canvas.getBoundingClientRect();
      const bounds=fridge.items.map(item=>{
        // Compute all rendered corners independently of the production bounds helper.
        const corners=[[-1,-1],[1,-1],[1,1],[-1,1]].map(([sx,sy])=>{
          const x=sx*item.width/2*(item.scale||1),y=sy*item.height/2*(item.scale||1);
          const r=item.rotation||0;
          const p=fridge.worldToViewport({x:item.x+x*Math.cos(r)-y*Math.sin(r),y:item.y+x*Math.sin(r)+y*Math.cos(r)});
          return {x:p.x+rect.left,y:p.y+rect.top};
        });
        return {id:item.id,locked:item.locked,left:Math.min(...corners.map(p=>p.x)),right:Math.max(...corners.map(p=>p.x)),top:Math.min(...corners.map(p=>p.y)),bottom:Math.max(...corners.map(p=>p.y))};
      });
      const missingNoteText=fridge.items.filter(item=>item.type==='note').filter(item=>{
        const context=document.createElement('canvas').getContext('2d');
        const drawn=[];
        // Grocery paper also draws decorative checklist markers between lines.
        context.fillText=(text)=>{if(text!=='*')drawn.push(text);};
        item.draw(context);
        const normalize=text=>text.replace(/\s+/g,' ').trim();
        return !normalize(drawn.join(' ')).includes(normalize(item.text));
      }).map(item=>item.id);
      return {bounds,missingNoteText,links:[...fridge.itemLinks].map(([id,a])=>({id,...a.getBoundingClientRect().toJSON()})),top:Math.max(document.querySelector('.access-bar').getBoundingClientRect().bottom,document.querySelector('#demo-notice').getBoundingClientRect().bottom),bottom:document.querySelector('#kit-tray').getBoundingClientRect().top,scale:fridge.camera.scale};
    });
    expect(geometry.missingNoteText).toEqual([]);
    expect(geometry.bounds.filter(b=>b.locked)).toHaveLength('FRIDGESHARE'.length+2);
    // Accepted clustered specimen is overview-first. Tablet text is at least
    // 80% of authored size; mobile readability is exercised with native pinch.
    expect(geometry.scale).toBeGreaterThanOrEqual(0.8);
    const regions=[...geometry.bounds,...geometry.links];
    for (const region of regions) {
      expect(region.left).toBeGreaterThanOrEqual(16);
      expect(region.right).toBeLessThanOrEqual(viewport.width-16);
      expect(region.top).toBeGreaterThanOrEqual(geometry.top+16);
      expect(region.bottom).toBeLessThanOrEqual(geometry.bottom-16);
    }
    const allowed = new Set(['demo-meals|demo-pizza','demo-groceries|demo-carrot','demo-plans|demo-pizza','demo-whiteboard|demo-photo-cat']);
    const overlaps = [];
    for (let i=0;i<regions.length;i++) for(let j=i+1;j<regions.length;j++) {
      const a=regions[i],b=regions[j];
      if (!(a.right<=b.left || b.right<=a.left || a.bottom<=b.top || b.bottom<=a.top)) {
        const pair = `${a.id}|${b.id}`;
        // Fixed source actions never receive the decorative overlap exception.
        expect(i < geometry.bounds.length && j < geometry.bounds.length && allowed.has(pair), pair).toBe(true);
        overlaps.push(pair);
      }
    }
    expect(overlaps.sort()).toEqual([...allowed].sort());
    for (const link of geometry.links) {
      const note=geometry.bounds.find(b=>b.id===link.id);
      expect(link.top-note.bottom).toBeGreaterThanOrEqual(7);
      expect(link.height).toBeGreaterThanOrEqual(44);
    }
    const screenshot=path.join(process.env.TMPDIR || os.tmpdir(),`fridge-demo-fit-${viewport.width}x${viewport.height}.png`);
    await page.screenshot({path:screenshot});
    await testInfo.attach('demo-fit',{path:screenshot,contentType:'image/png'});
    // A poll/snapshot must not undo the framing, and panning must still work.
    const before=await page.evaluate(()=>({...window.openFridge.camera}));
    await page.evaluate(()=>window.openFridge.applyRemoteState(window.openFridge.getState()));
    expect(await page.evaluate(()=>window.openFridge.camera)).toEqual(before);
    await page.mouse.move(viewport.width-40,geometry.top+40);
    await page.mouse.wheel(0,60);
    await expect.poll(()=>page.evaluate(()=>window.openFridge.camera.y)).not.toBe(before.y);
  });
}

for (const viewport of [{width:1280,height:577},{width:1366,height:650},{width:1024,height:600},{width:1280,height:720}]) {
  test(`source actions remain separate and reachable through short-desktop zoom at ${viewport.width}x${viewport.height}`,async({page})=>{
    await page.setViewportSize(viewport);
    await page.goto(base);
    await page.waitForFunction(()=>window.openFridge?.items.length===23);
    const original=await (await page.request.get(`${base}/api/boards/demo-board`)).json();
    const check=async()=>{
      const links=page.locator('.item-project-link');
      const boxes=await links.evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().toJSON()));
      for(let i=0;i<boxes.length;i++) for(let j=i+1;j<boxes.length;j++) {
        const a=boxes[i],b=boxes[j];
        expect(a.right<=b.left || b.right<=a.left || a.bottom<=b.top || b.bottom<=a.top,'fixed actions must not occlude either full label').toBe(true);
      }
      if(boxes.length) { expect(boxes).toHaveLength(2); return; }
      // Existing compact navigation must work with ordinary mouse selection,
      // not just a synthetic call to the selection helper.
      for(const id of ['demo-welcome','demo-project']) {
        const point=await page.evaluate(id=>{const f=openFridge,n=f.items.find(n=>n.id===id),p=f.worldToViewport(n),r=f.canvas.getBoundingClientRect();return {x:p.x+r.left,y:p.y+r.top};},id);
        await page.mouse.click(point.x,point.y);
        const action=page.locator('#touch-item-actions a');
        await expect(action).toBeVisible();
        await expect(action).toHaveText('Open project ↗');
        await expect(action).toHaveAttribute('href','https://github.com/nacho-labs-llc/fridgeshare');
        await expect(action).toHaveAttribute('rel','noopener noreferrer');
        const box=await action.boundingBox();
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(await action.evaluate(a=>{const r=a.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===a;})).toBe(true);
        await expect(page.locator('#touch-item-actions button')).toHaveCount(0);
      }
    };
    await check();
    // Native Ctrl-wheel changes zoom without changing the viewport breakpoint.
    const scale=await page.evaluate(()=>openFridge.camera.scale);
    await page.mouse.move(viewport.width-40,viewport.height/2);
    await page.keyboard.down('Control'); await page.mouse.wheel(0,220); await page.keyboard.up('Control');
    await expect.poll(()=>page.evaluate(()=>openFridge.camera.scale)).toBeLessThan(scale);
    await check();
    await page.setViewportSize({width:1440,height:900});
    await expect(page.locator('.item-project-link')).toHaveCount(2);
    await check();
    expect((await (await page.request.get(`${base}/api/boards/demo-board`)).json()).items).toEqual(original.items);
  });
}

test('demo opens centered on rendered content, including visitor-resized notes, and stays centered after resize',async({page})=>{
  await page.setViewportSize({width:1440,height:900});
  await page.goto(base);
  await expect(page.locator('.item-project-link')).toHaveCount(2);
  await page.evaluate(async()=>{
    const f=window.openFridge,state=f.getState();
    Object.assign(state.items.find(n=>n.id==='demo-edit-me'),{x:881,y:43,width:400,height:263,rotation:0.1162});
    f.demoViewInitialized=false;
    f.loadState(state);
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
  const framing=()=>page.evaluate(()=>{
    const f=window.openFridge,v=f.getVisibleCanvasRect(),r=f.canvas.getBoundingClientRect();
    const regions=f.items.map(n=>{const b=f.getItemBounds(n),a=f.worldToViewport({x:b.minX,y:b.minY}),z=f.worldToViewport({x:b.maxX,y:b.maxY});return {left:a.x,right:z.x,top:a.y,bottom:z.y};});
    for(const a of f.itemLinks.values()) {const b=a.getBoundingClientRect();regions.push({left:b.left-r.left,right:b.right-r.left,top:b.top-r.top,bottom:b.bottom-r.top});}
    const left=Math.min(...regions.map(b=>b.left)),right=Math.max(...regions.map(b=>b.right));
    const top=Math.min(...regions.map(b=>b.top)),bottom=Math.max(...regions.map(b=>b.bottom));
    const b=f.getState().bounds,c=f.camera;
    const dx=(left+right-v.left-v.right)/2,dy=(top+bottom-v.top-v.bottom)/2;
    const clamp=(n,a,z)=>Math.max(a,Math.min(z,n));
    const idealX=c.x+dx/c.scale,idealY=c.y+dy/c.scale;
    return {dx,dy,expectedDx:(idealX-clamp(idealX,b.minX,b.maxX-f.width/c.scale))*c.scale,
      expectedDy:(idealY-clamp(idealY,b.minY,b.maxY-f.height/c.scale))*c.scale,
      cover:c.x>=b.minX-1e-7&&c.y>=b.minY-1e-7&&c.x+f.width/c.scale<=b.maxX+1e-7&&c.y+f.height/c.scale<=b.maxY+1e-7,
      left:left-v.left,right:v.right-right,top:top-v.top,bottom:v.bottom-bottom};
  });
  for(const viewport of [{width:1440,height:900},{width:1920,height:1080},{width:768,height:1024}]) {
    await page.setViewportSize(viewport);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const actual=await framing();
    // Prefer content centering, but never expose outside the finite board to achieve it.
    expect(actual.cover).toBe(true);
    expect(Math.abs(actual.dx-actual.expectedDx)).toBeLessThanOrEqual(2);
    expect(Math.abs(actual.dy-actual.expectedDy)).toBeLessThanOrEqual(2);
    for(const edge of ['left','right','top','bottom']) expect(actual[edge]).toBeGreaterThanOrEqual(7);
  }
});

test('seeded demo whiteboard: pencil, marker and Done are reachable by real clicks at 1024x768',async({page})=>{
  await page.setViewportSize({width:1024,height:768});
  await page.goto(base);
  await expect(page.locator('.item-project-link')).toHaveCount(2);
  const pencil=await page.evaluate(()=>{
    const f=window.openFridge,b=f.items.find(i=>i.type==='dryEraseBoard');
    const l={x:b.width/2-14,y:-b.height/2+14},c=Math.cos(b.rotation),s=Math.sin(b.rotation);
    const p=f.worldToViewport({x:b.x+l.x*c-l.y*s,y:b.y+l.x*s+l.y*c}),r=f.canvas.getBoundingClientRect();
    return {x:r.left+p.x,y:r.top+p.y};
  });
  await page.mouse.click(pencil.x,pencil.y);
  const toolbar=page.getByRole('toolbar',{name:'Drawing toolbar'});
  await expect(toolbar).toBeVisible();
  // Fully on screen and below the access bar.
  const box=await toolbar.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x+box.width).toBeLessThanOrEqual(1024);
  const accessBottom=await page.evaluate(()=>document.querySelector('.access-bar').getBoundingClientRect().bottom);
  expect(box.y).toBeGreaterThanOrEqual(accessBottom);
  // Real, un-forced clicks: Playwright fails if a project link or other element intercepts them.
  await page.getByRole('button',{name:'Red marker'}).click();
  await expect(page.getByRole('button',{name:'Red marker'})).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Done',exact:true}).click();
  await expect(toolbar).toHaveCount(0);
  expect(await page.evaluate(()=>window.openFridge.drawingBoard===null && window.openFridge.items.every(i=>!i.isEditing))).toBe(true);
});

test('every styled tray stays above seeded project links and header controls stay separate', async ({page}) => {
  test.setTimeout(60_000);
  for (const viewport of [{width:390,height:844},{width:1024,height:768}]) {
    await page.setViewportSize(viewport);
    for (const style of ['classic','corner-chip','paint-shelf','pill-fan','toybox','caddy','dock']) {
      await page.goto(base);
      await page.waitForFunction(()=>window.openFridge);
      await page.locator('#appearance-button').click();
      await page.locator(`#tray-style-selector [data-tray-style="${style}"]`).click();
      await page.keyboard.press('Escape');
      await page.getByRole('tab',{name:'Letters',exact:true}).click();
      const letter=page.getByRole('button',{name:'Add Z magnet',exact:true});
      await letter.scrollIntoViewIfNeeded();
      expect(await letter.evaluate(button=>{
        const r=button.getBoundingClientRect();
        return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===button;
      })).toBe(true);
      const overlaps=await page.evaluate(()=>{
        const selectors=['#mode-pill','#appearance-button','#help-button','.access-bar > :not([hidden])'];
        const boxes=selectors.flatMap(s=>[...document.querySelectorAll(s)]).map(e=>({id:e.id||e.textContent,r:e.getBoundingClientRect()})).filter(e=>e.r.width&&e.r.height);
        const collisions=[];
        for(let i=0;i<boxes.length;i++)for(let j=i+1;j<boxes.length;j++){
          const a=boxes[i],b=boxes[j];
          if(a.r.left<b.r.right&&a.r.right>b.r.left&&a.r.top<b.r.bottom&&a.r.bottom>b.r.top)collisions.push([a.id,b.id]);
        }
        return collisions;
      });
      expect(overlaps).toEqual([]);
    }
  }
});
