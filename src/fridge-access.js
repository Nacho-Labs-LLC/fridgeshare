(function () {
  const pinInput = '<input name="pin" id="unlock-pin" type="password" inputmode="numeric" pattern="[0-9]{8}" minlength="8" maxlength="8" autocomplete="off" required aria-describedby="pin-help">';
  class FridgeAccess {
    constructor({ boardId = '', demo = false, onChange = () => {} } = {}) {
      this.boardId = boardId;
      this.demo = demo;
      this.session = '';
      this.access = { role: 'viewer', editorMode: 'pin', capabilities: {} };
      this.onChange = onChange;
      this.lastActivity = 0;
      this.buildUI();
      if (!demo) {
        for (const type of ['pointerdown', 'pointermove', 'keydown', 'input', 'wheel']) document.addEventListener(type, e => {
          if (e.isTrusted) this.activity();
        }, { passive: true });
        this.timer = window.setInterval(() => {
          if (this.access.expiresAt && Date.now() >= this.access.expiresAt) {
            this.session = '';
            const open = this.access.editorMode === 'open';
            this.setAccess({...this.access, role:open ? 'editor' : 'viewer', expiresAt:null, capabilities:{editItems:open,manageLocks:false,manageBoard:false,manageInstance:false}});
          }
          this.refresh().catch(() => {});
        }, 1000);
      }
    }
    headers() { return this.session ? { 'X-Fridge-Session': this.session } : {}; }
    async request(url, method = 'GET', body) {
      const response = await fetch(url, { method, headers: {Accept:'application/json', ...this.headers(), ...(body ? {'Content-Type':'application/json'} : {})}, ...(body ? {body:JSON.stringify(body)} : {}) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) { const error = new Error(data.error || `Request failed (${response.status}).`); error.status = response.status; throw error; }
      return data;
    }
    setAccess(access) {
      if (!access) return;
      const previous = this.access;
      this.access = access;
      const indicator = document.querySelector('#role-indicator');
      const label = ({viewer:'Viewer', editor:'Editor', admin:'Admin', superadmin:'Superadmin'})[access.role] || access.role;
      if (indicator.textContent !== label) indicator.textContent = label;
      document.querySelector('#signout-button').hidden = !this.session;
      document.querySelector('#settings-button').hidden = !access.capabilities?.manageBoard;
      if (!access.capabilities?.manageBoard && this.settingsDialog?.open) this.settingsDialog.close();
      this.onChange(access, previous);
    }
    async refresh() {
      if (this.demo) return;
      const session = this.session;
      const {access} = await this.request(`/api/auth/session?boardId=${encodeURIComponent(this.boardId)}`);
      if (session !== this.session) return;
      // No polling request is activity. Clear expired/revoked page-memory grants.
      if (this.session && access && !access.expiresAt) this.session = '';
      this.setAccess(access);
    }
    async activity() {
      if (!this.session || Date.now() - this.lastActivity < Math.min(15000, (this.access.idleTimeoutMs || 300000) / 3)) return;
      this.lastActivity = Date.now();
      const session = this.session;
      try { const {access} = await this.request('/api/auth/activity','POST',{boardId:this.boardId}); if (session === this.session) this.setAccess(access); } catch { await this.refresh().catch(() => {}); }
    }
    async signout() {
      try { await this.request('/api/auth/signout','POST',{}); } finally { this.session = ''; await this.refresh(); }
    }
    buildUI() {
      const bar = document.createElement('div'); bar.className = 'access-bar';
      bar.innerHTML = '<span id="role-indicator" role="status">Viewer</span><button id="unlock-button" type="button">Unlock</button><button id="signout-button" type="button" hidden>Sign out</button><button id="settings-button" type="button" hidden>Board settings</button><button id="copy-board-url" type="button">Copy board URL</button><a href="/">Boards</a>';
      document.body.append(bar);
      const dialog = document.createElement('dialog'); dialog.className = 'pin-dialog'; dialog.setAttribute('aria-labelledby','unlock-title');
      dialog.innerHTML = `<form><h2 id="unlock-title">Unlock ${this.boardId ? 'board' : 'instance'}</h2><label>Unlock role<select id="unlock-role" aria-label="Unlock role">${this.boardId ? '<option value="admin">Admin</option><option value="editor">Editor</option><option value="instance">Superadmin</option>' : '<option value="instance">Superadmin</option>'}</select></label><label for="unlock-pin">8-digit PIN</label>${pinInput}<p id="pin-help">Exactly 8 digits. Access ends after inactivity or reload. No remember option.</p><p role="alert" id="pin-error"></p><div class="dialog-actions"><button type="button" id="cancel-unlock">Cancel</button><button type="submit">Confirm unlock</button></div></form>`;
      document.body.append(dialog); this.dialog = dialog;
      const input = dialog.querySelector('input');
      const clear = () => { input.value = ''; dialog.querySelector('#pin-error').textContent = ''; };
      document.querySelector('#unlock-button').hidden = this.demo;
      document.querySelector('#unlock-button').onclick = () => { clear(); dialog.showModal(); input.focus(); };
      dialog.querySelector('#cancel-unlock').onclick = () => dialog.close();
      dialog.addEventListener('close', () => { clear(); document.querySelector('#unlock-button').focus(); });
      dialog.querySelector('form').onsubmit = async e => {
        e.preventDefault(); const pin = input.value; input.value = '';
        if (!/^[0-9]{8}$/.test(pin)) { dialog.querySelector('#pin-error').textContent = 'Enter exactly 8 digits.'; return; }
        const button = dialog.querySelector('[type=submit]'); button.disabled = true;
        try {
          const role = dialog.querySelector('select').value;
          const payload = this.boardId && role !== 'instance' ? {scope:'board', boardId:this.boardId, role, pin} : {scope:'instance',pin};
          const result = await this.request('/api/auth/unlock','POST',payload);
          this.session = result.session; this.lastActivity = Date.now(); this.setAccess(result.access); dialog.close();
        } catch (error) { dialog.querySelector('#pin-error').textContent = error.message; input.focus(); }
        finally { button.disabled = false; }
      };
      document.querySelector('#signout-button').onclick = () => this.signout().catch(e => this.message(e.message));
      document.querySelector('#settings-button').onclick = () => this.openSettings().catch(e => this.message(e.message));
      document.querySelector('#copy-board-url').onclick = async () => { try { const url = new URL(location.href); url.hash=''; url.search=''; await navigator.clipboard.writeText(url.href); this.message('Copied board URL.'); } catch { this.message('Could not copy board URL.'); } };
    }
    message(text) { const el = document.querySelector('#toast') || document.querySelector('#directory-status'); if (el) { el.textContent = text; el.classList.add('is-visible'); } }
    async openSettings() {
      if (!this.access.capabilities?.manageBoard) return;
      const data = await this.request(`/api/boards/${encodeURIComponent(this.boardId)}/settings`);
      const settings = data.settings || data;
      this.settingsDialog?.remove();
      const dialog = document.createElement('dialog'); dialog.className='pin-dialog settings-dialog'; dialog.setAttribute('aria-label','Board settings'); this.settingsDialog = dialog;
      dialog.innerHTML = '<h2>Board settings</h2><form id="board-settings-form"><label>Board title<input name="title" maxlength="80" required></label><label>Editor access<select name="editorMode" aria-label="Editor access"><option value="open">Open editing</option><option value="pin">Editor PIN required</option></select></label><label>New editor PIN<input name="editorPin" type="password" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="off"></label><button>Save board settings</button></form><form id="board-pin-form"><h3>Change admin PIN</h3><label>Current admin PIN<input name="currentPin" type="password" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="off" required></label><label>New admin PIN<input name="newPin" type="password" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="off" required></label><button>Change admin PIN</button></form><h3>Item locks</h3><div id="item-lock-list"></div><p role="alert" id="settings-error"></p><button type="button" id="close-settings">Close settings</button>';
      document.body.append(dialog);
      const form=dialog.querySelector('#board-settings-form'); form.elements.title.value=settings.title || ''; form.elements.editorMode.value=settings.editorMode || 'open';
      const submit = async (event,url,method,body) => {
        event.preventDefault();
        try { await this.request(url,method,body); dialog.close(); this.session=''; await this.refresh(); this.message('Settings changed. Unlock again to continue.'); } catch(e) { dialog.querySelector('#settings-error').textContent=e.message; } finally { dialog.querySelectorAll('input[type=password]').forEach(el => {el.value='';}); }
      };
      form.onsubmit = e => { const body={title:form.elements.title.value,editorMode:form.elements.editorMode.value}; if(form.elements.editorPin.value) body.editorPin=form.elements.editorPin.value; return submit(e,`/api/boards/${encodeURIComponent(this.boardId)}/settings`,'PATCH',body); };
      const pinForm=dialog.querySelector('#board-pin-form'); pinForm.onsubmit=e=>submit(e,`/api/boards/${encodeURIComponent(this.boardId)}/admin-pin`,'PUT',{currentPin:pinForm.elements.currentPin.value,newPin:pinForm.elements.newPin.value});
      const list=dialog.querySelector('#item-lock-list');
      for(const item of window.openFridge?.items || []) {
        const button=document.createElement('button'); button.type='button';
        const label=String(item.text || item.label || item.caption || item.type).slice(0,60);
        const update=()=>{button.textContent=`${item.locked ? 'Unlock' : 'Lock'} item: ${label}`;button.setAttribute('aria-pressed',String(item.locked));}; update();
        button.onclick=()=>{window.openFridge.setItemLocked(item,!item.locked);update();}; list.append(button);
      }
      dialog.querySelector('#close-settings').onclick=()=>dialog.close();
      dialog.addEventListener('close',()=>dialog.querySelectorAll('input[type=password]').forEach(el=>{el.value='';}));
      dialog.showModal();
    }
  }
  window.FridgeAccess=FridgeAccess;
})();
