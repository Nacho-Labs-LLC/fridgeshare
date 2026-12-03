(function () {
  let initialized = false;
  // Only the dedicated demo's successful server bootstrap may enable this loader.
  // No URL switches, board content, storage settings or visitor link text are used.
  window.initDemoAnalytics = function (bootstrap) {
    if (initialized || bootstrap?.demo !== true || bootstrap.mode !== 'selfhost' || bootstrap.boardId !== 'demo-board') return;
    if (!['/', '/b/demo-board'].includes(location.pathname)) return;
    const config = bootstrap.analytics;
    if (!config || typeof config.origin !== 'string' || typeof config.siteId !== 'string') return;
    if (!/^[1-9][0-9]*$/.test(config.siteId) || !Number.isSafeInteger(Number(config.siteId)) || /[\s\\]/.test(config.origin)) return;
    let origin;
    try {
      const url = new URL(config.origin);
      const safeHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$|^\[[0-9a-f:]+\]$/;
      if (url.protocol !== 'https:' || url.username || url.password || url.origin !== config.origin || !safeHost.test(url.hostname) || url.hostname.length > 253) return;
      origin = url.origin;
    } catch { return; }
    initialized = true;
    // Also cover a plugin initialized after the core queue has been drained.
    window.matomoHeatmapSessionRecordingAsyncInit = () => { window.Matomo?.HeatmapSessionRecording?.disable(); };
    let failed = false;
    let interacted = false;
    const queue = window._paq = [];
    const push = command => { if (!failed) { try { window._paq.push(command); } catch { /* Analytics must never interrupt the app. */ } } };
    let referrer = '';
    try {
      const url = new URL(document.referrer);
      if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) referrer = url.origin + '/';
    } catch { /* Missing or non-web referrer: intentionally report none. */ }
    const projects = new Map([
      ['https://github.com/nacho-labs-llc/fridgeshare', 'Source'],
      ['https://fridgeshare.com/', 'Site'],
    ]);
    const canonicalUrl = location.origin + '/';
    // Matomo also reads raw location.href for tracker_install_check, AFTER
    // setCustomUrl. Its documented processor runs after that append (and plugin
    // request fields). Rebuild rather than denylist: unknown/debug/identity or
    // content parameters must never escape this aggregate-only demo boundary.
    // https://developer.matomo.org/api-reference/tracking-javascript#advanced-uses
    const processRequest = request => {
      const input = new URLSearchParams(request);
      const output = new URLSearchParams({ idsite: config.siteId });
      for (const key of ['rec', 'apiv', 'r', 'h', 'm', 's', 'cookie', 'send_image']) {
        const value = input.get(key);
        if (value !== null && /^[0-9]{1,10}$/.test(value)) output.set(key, value);
      }
      output.set('url', canonicalUrl);
      output.set('action_name', 'FridgeShare public demo');
      output.set('urlref', referrer);
      if (input.get('e_c') === 'Demo' && ['Interact', 'Source', 'Site'].includes(input.get('e_a'))) {
        output.set('e_c', 'Demo');
        output.set('e_a', input.get('e_a'));
      }
      const link = input.get('link');
      if (projects.has(link)) output.set('link', link);
      return output.toString();
    };
    queue.push(
      ['disableCookies'], ['disableBrowserFeatureDetection'], ['disablePerformanceTracking'],
      ['disableCampaignParameters'], ['setDoNotTrack', true],
      ['setTrackerUrl', origin + '/matomo.php'], ['setSiteId', config.siteId],
      // Both public demo paths report the canonical root; never query/hash/board IDs.
      ['setCustomUrl', location.origin + '/'], ['setDocumentTitle', 'FridgeShare public demo'],
      ['setReferrerUrl', referrer],
      ['setCustomRequestProcessing', processRequest],
      // Documented optional plugin API, guarded so a core-only Matomo also works.
      [function () {
        this.HeatmapSessionRecording?.disable();
        window.Matomo?.HeatmapSessionRecording?.disable();
      }],
      ['trackPageView']
    );
    const interact = event => {
      if (!event.isTrusted || interacted || failed) return;
      interacted = true;
      push(['trackEvent', 'Demo', 'Interact']);
    };
    document.querySelector('#fridge-canvas')?.addEventListener('pointerdown', event => {
      if (event.button === 0) interact(event);
    }, { passive: true });
    document.addEventListener('click', event => {
      if (!event.isTrusted || failed || !(event.target instanceof Element)) return;
      const creation = event.target.closest('#alphabet-buttons button, #emoji-grid button, #add-note-button, #add-board-button');
      if (creation && !creation.disabled && creation.getClientRects().length) interact(event);
      const link = event.target.closest('a.item-project-link');
      if (!link) return;
      let url;
      try { url = new URL(link.href); } catch { return; }
      // Exact static destinations only. No generic link/content/form tracking.
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return;
      const label = projects.get(url.href);
      if (!label) return;
      push(['trackEvent', 'Demo', label]);
      push(['trackLink', url.href, 'link']);
    }, { passive: true });
    const script = document.createElement('script');
    script.async = true;
    script.src = origin + '/matomo.js';
    script.referrerPolicy = 'no-referrer';
    script.onerror = () => { failed = true; queue.length = 0; };
    document.head.append(script);
  };
})();
