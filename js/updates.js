/* 表示中の版を明示し、対戦を中断せず最新版へ切り替える。 */
(function () {
  const D = window.DOM;
  const api = D.updates = { current: 'v103', available: null, checking: false, registration: null, status: '' };
  function draw() {
    const status = document.getElementById('update-check-status'), check = document.getElementById('check-for-update');
    if (status) status.textContent = api.checking ? '更新を確認中…' : api.status;
    if (check) { check.disabled = api.checking; check.textContent = api.checking ? '確認中…' : '更新を確認'; }
    let host = document.getElementById('update-notice');
    if (!api.available) { if (host) host.remove(); return; }
    if (!host) { host = document.createElement('div'); host.id = 'update-notice'; host.className = 'update-notice'; host.setAttribute('role', 'status'); document.body.appendChild(host); }
    host.replaceChildren();
    const inGame = D.UI && D.UI.store && D.UI.store.state && !D.UI.store.state.gameOver && !['home', 'setup'].includes(D.UI.view);
    if (inGame) { host.remove(); return; }
    const text = document.createElement('span');
    text.textContent = inGame ? '新しいバージョンがあります。対戦終了後に更新できます。' : '新しいバージョンがあります。';
    const button = document.createElement('button'); button.className = 'btn btn-sm'; button.textContent = '最新版に更新'; button.disabled = !!inGame;
    button.onclick = () => api.apply(); host.append(text, button);
  }
  api.check = async function () {
    if (api.checking || typeof fetch !== 'function' || !/^https?:$/.test(location.protocol)) return;
    api.checking = true;
    draw();
    try {
      const response = await fetch('version.json?t=' + Date.now(), { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (response.ok) {
        const info = await response.json();
        if (/^v\d+$/.test(info.version)) api.available = Number(info.version.slice(1)) > Number(api.current.slice(1)) ? info.version : null;
        api.status = api.available ? '新しいバージョンがあります。' : '最新版です。';
      }
      if (api.registration) await api.registration.update();
    } catch (e) { api.status = '通信できるときに更新を確認できます。'; }
    finally { api.checking = false; draw(); }
  };
  api.apply = function () {
    if (D.UI && D.UI.store && D.UI.store.state && !D.UI.store.state.gameOver && !['home', 'setup'].includes(D.UI.view)) return;
    const url = new URL(location.href); url.searchParams.set('v', api.available || api.current); location.replace(url.href);
  };
  api.render = draw;
  async function boot() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
      try { api.registration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }); } catch (e) { /* noop */ }
    }
    api.check(); window.addEventListener('focus', api.check);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true }); else boot();
})();
