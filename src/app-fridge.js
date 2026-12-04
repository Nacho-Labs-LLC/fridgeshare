(function () {
  function namedBoardFromPath() {
    const match = location.pathname.match(/^\/b\/([a-z0-9][a-z0-9-]{2,62}[a-z0-9])$/i);
    return match ? match[1].toLowerCase() : '';
  }
  async function loadBootstrap() {
    const response = await fetch(`/api/bootstrap?path=${encodeURIComponent(location.pathname)}`, {headers:{Accept:'application/json'}});
    if (!response.ok) throw new Error('Board could not be loaded.');
    return response.json();
  }
  window.addEventListener('DOMContentLoaded', async () => {
    try {
      const bootstrap = await loadBootstrap();
      const boardId = bootstrap.boardId || namedBoardFromPath();
      const demo = bootstrap.demo === true;
      const persistence = new window.FridgeStorage.BoardPersistence({boardId, endpoint:bootstrap.apiBase || '/api/boards', generation:bootstrap.generation ?? null});
      const controller = new window.FridgeAccess({boardId, demo, onChange:access => {
        persistence.session = controller.session;
        window.openFridge?.setAccess(access);
      }});
      if (demo) {
        controller.setAccess(bootstrap.access || {role:'editor',editorMode:'open',capabilities:{editItems:true,manageLocks:false,manageBoard:false,manageInstance:false}});
        const notice=document.createElement('p'); notice.id='demo-notice'; notice.className='demo-notice';
        const reset=bootstrap.nextResetAt ? new Date(bootstrap.nextResetAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) : '';
        notice.textContent=`Public demo · resets ${reset ? `at ${reset}` : 'periodically'} · Shared with everyone. No private uploads.`;
        document.body.append(notice);
      } else await controller.refresh();
      window.openFridge = new window.FridgeCanvas(document.querySelector('#fridge-canvas'), {fridgeId:boardId,mode:'remote',persistence,access:controller.access,accessController:controller,demo});
      if (demo && bootstrap.analytics) {
        const analytics = document.createElement('script');
        analytics.src = '/src/demo-analytics.js';
        analytics.onload = () => { try { window.initDemoAnalytics?.(bootstrap); } catch { /* Optional analytics must not affect editing. */ } };
        analytics.onerror = () => {}; // A blocked local loader is non-fatal too.
        document.head.append(analytics);
      }
    } catch (error) { document.querySelector('#toast').textContent=error.message; }
  });
})();
