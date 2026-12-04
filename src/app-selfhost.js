(function () {
  const list=document.querySelector('#board-list');
  const title=document.querySelector('#board-title');
  const slug=document.querySelector('#board-slug');
  const adminPin=document.querySelector('#board-admin-pin');
  const editorMode=document.querySelector('#board-editor-mode');
  const editorPin=document.querySelector('#board-editor-pin');
  const create=document.querySelector('#create-board');
  const status=document.querySelector('#directory-status');
  let loading=false;
  let listSignature='';
  const controller=new window.FridgeAccess({onChange:access=>{
    create.disabled=!access.capabilities?.manageInstance;
    document.querySelector('.directory-create').hidden=!access.capabilities?.manageInstance;
    if (!access.capabilities?.manageInstance) {
      adminPin.value=''; editorPin.value='';
      document.querySelector('#instance-pin-form')?.reset();
      list.querySelectorAll('.legacy-pin-setup').forEach(form=>{form.reset();form.remove();});
      listSignature='';
    }
    if (!loading) loadBoards();
    renderInstanceControls(access);
  }});
  const slugify=value=>String(value).toLowerCase().trim().replace(/[^a-z0-9-]+/g,'-').replace(/^-|-$/g,'');
  title.oninput=()=>{if(!slug.dataset.touched) slug.value=slugify(title.value);};
  slug.oninput=()=>{slug.dataset.touched='true';};
  editorMode.onchange=()=>{editorPin.hidden=editorMode.value!=='pin';if(editorPin.hidden) editorPin.value='';};
  function renderInstanceControls(access) {
    let section=document.querySelector('#instance-pin-section');
    if(!section) {
      section=document.createElement('section'); section.id='instance-pin-section'; section.className='directory-create';
      section.innerHTML='<form id="instance-pin-form"><h2>Change instance PIN</h2><label>Current instance PIN<input name="currentPin" type="password" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="off" required></label><label>New instance PIN<input name="newPin" type="password" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="off" required></label><button>Change instance PIN</button></form>';
      document.querySelector('.directory-shell').append(section);
      const form=section.querySelector('form');form.onsubmit=async e=>{
        e.preventDefault();
        try{await controller.request('/api/instance/pin','PUT',{currentPin:form.elements.currentPin.value,newPin:form.elements.newPin.value});controller.session='';await controller.refresh();status.textContent='Instance PIN changed. Unlock again.';}catch(error){status.textContent=error.message;}finally{form.reset();}
      };
    }
    section.hidden=!access.capabilities?.manageInstance;
  }
  function renderLegacyPinSetup(board, details) {
    const form=document.createElement('form');form.className='legacy-pin-setup';
    form.innerHTML='<p>This existing board has no admin PIN. Set one without recreating the board or changing its contents. Then open the board, unlock as Admin and use Board settings to set an editor PIN.</p><label>Initial board admin PIN<input name="adminPin" type="password" inputmode="numeric" pattern="[0-9]{8}" minlength="8" maxlength="8" autocomplete="off" required></label><button type="submit">Set initial admin PIN</button>';
    form.onsubmit=async event=>{
      event.preventDefault();
      const pin=form.elements.adminPin.value;form.reset();
      if(!controller.access.capabilities?.manageInstance) return;
      if(!/^[0-9]{8}$/.test(pin)) {status.textContent='PIN must be exactly 8 digits.';return;}
      const button=form.querySelector('button');button.disabled=true;
      try {
        await controller.request(`/api/selfhost/boards/${encodeURIComponent(board.slug)}/admin-pin`,'POST',{adminPin:pin});
        await loadBoards();
        status.textContent='Admin PIN configured. Open the existing board, unlock as Admin, then set an editor PIN in Board settings.';
      } catch(error) {
        status.textContent=error.message;
        if(error.status===401 || error.status===403) await controller.refresh().catch(()=>{});
      } finally {form.reset();button.disabled=false;}
    };
    details.append(form);
  }
  async function loadBoards() {
    loading=true;
    const session=controller.session;
    try {
      const data=await controller.request('/api/selfhost/boards');
      if(session!==controller.session) return;
      const signature=JSON.stringify([Boolean(controller.access.capabilities?.manageInstance),data.boards]);
      if(signature===listSignature) return;
      listSignature=signature;
      list.textContent='';
      if(!data.boards?.length) {list.textContent='No boards yet.';return;}
      for(const board of data.boards) {
        const article=document.createElement('article');article.className='board-row';
        const details=document.createElement('div');const heading=document.createElement('h2');heading.textContent=board.title;
        const link=document.createElement('a');link.href=`/b/${board.slug}`;link.textContent=`Open /b/${board.slug}`;
        details.append(heading,link);article.append(details);
        if(controller.access.capabilities?.manageInstance) {
          if(board.adminPinSetupRequired===true) renderLegacyPinSetup(board,details);
          const button=document.createElement('button');button.type='button';button.textContent='Delete';
          button.onclick=async()=>{if(!confirm(`Delete "${board.title}"? This cannot be undone.`)) return;try{await controller.request(`/api/selfhost/boards/${encodeURIComponent(board.slug)}`,'DELETE');await loadBoards();status.textContent='Board deleted.';}catch(error){status.textContent=error.message;}};
          article.append(button);
        }
        list.append(article);
      }
    }catch(error){status.textContent=error.message;}finally{loading=false;if(session!==controller.session) loadBoards();}
  }
  create.onclick=async()=>{
    if(!controller.access.capabilities?.manageInstance) return;
    if(!/^[0-9]{8}$/.test(adminPin.value) || (editorMode.value==='pin' && !/^[0-9]{8}$/.test(editorPin.value))) {status.textContent='PINs must be exactly 8 digits.';return;}
    const body={title:title.value.trim(),slug:slugify(slug.value || title.value),adminPin:adminPin.value,editorMode:editorMode.value,...(editorMode.value==='pin'?{editorPin:editorPin.value}:{})};
    adminPin.value='';editorPin.value='';create.disabled=true;
    try{const data=await controller.request('/api/selfhost/boards','POST',body);location.href=data.url || `/b/${body.slug}`;}catch(error){status.textContent=error.message;create.disabled=false;}
  };
  document.querySelector('.directory-create').hidden=true;
  status.textContent='Unlock with the operator-provisioned instance PIN to create or delete boards.';
  controller.refresh().catch(error=>{status.textContent=error.message;});
})();
