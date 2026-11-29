/* アカウントのプリセットはサーバ保存。認証用トークンだけをこのタブに保持する。 */
(function () {
  const D = window.DOM, key = 'dominion-account-session';
  const A = D.account = { user: null, presets: [], revision: 0, busy: false, error: '' };
  let token = '', generation = 0;
  try { token = sessionStorage.getItem(key) || ''; } catch (e) { /* noop */ }
  function changed() { window.dispatchEvent(new Event('dominion-account-change')); }
  function baseUrl() { return D.resolveServerUrl().replace(/^ws/, 'http').replace(/\/ws\/?$/, ''); }
  async function request(path, method = 'GET', body, timeout = 20000) {
    const response = await fetch(baseUrl() + '/api/account' + path, {
      method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout), cache: 'no-store',
    });
    let data;
    try { data = await response.json(); } catch (e) { throw new Error('接続の準備に時間がかかっています。少し待って再試行してください。'); }
    if (!response.ok) {
      if (response.status === 401) { token = ''; A.user = null; A.presets = []; try { sessionStorage.removeItem(key); } catch (e) { /* noop */ } }
      throw new Error(data.error || '保存できませんでした。');
    }
    return data;
  }
  async function run(fn) {
    if (A.busy) return false;
    A.busy = true; A.error = ''; changed();
    try { await fn(); return true; }
    catch (e) {
      A.error = ['TimeoutError', 'AbortError'].includes(e.name) || /Failed to fetch|fetch failed|NetworkError|Load failed/i.test(e.message)
        ? 'サーバに接続できません。少し待って再試行してください。' : e.message;
      return false;
    }
    finally { A.busy = false; changed(); }
  }
  async function load() {
    const current = generation;
    const data = await request('/presets');
    if (current !== generation) return;
    A.presets = data.presets; A.revision = data.revision;
  }
  A.login = (username, password, register) => run(async () => {
    generation++; A.presets = []; A.revision = 0;
    const status = await request('/status', 'GET', undefined, 60000);
    if (!status.available) throw new Error('アカウントの保存先がまだ設定されていません。');
    const data = await request(register ? '/register' : '/login', 'POST', { username, password });
    token = data.token; A.user = data.user;
    try { sessionStorage.setItem(key, token); } catch (e) { /* noop */ }
    await load();
  });
  A.logout = () => run(async () => {
    try { await request('/logout', 'POST', {}); } finally {
      generation++; token = ''; A.user = null; A.presets = []; A.revision = 0;
      try { sessionStorage.removeItem(key); } catch (e) { /* noop */ }
    }
  });
  A.reload = () => run(load);
  A.deleteAccount = () => run(async () => {
    await request('', 'DELETE'); generation++; token = ''; A.user = null; A.presets = []; A.revision = 0;
    try { sessionStorage.removeItem(key); } catch (e) { /* noop */ }
  });
  async function save(presets) {
    const data = await request('/presets', 'PUT', { revision: A.revision, presets });
    A.presets = data.presets; A.revision = data.revision;
  }
  A.add = (input) => run(async () => {
    if (!A.user) throw new Error('ログインしてください。');
    const id = crypto.randomUUID().replace(/-/g, '');
    const preset = D.normalizePreset(Object.assign({}, input, { id }));
    await save(A.presets.concat(preset));
  });
  A.rename = (id, name) => run(() => save(A.presets.map((p) => p.id === id ? D.normalizePreset(Object.assign({}, p, { name })) : p)));
  A.remove = (id) => run(() => save(A.presets.filter((p) => p.id !== id)));
  A.restore = () => token ? run(async () => { A.user = (await request('/me', 'GET', undefined, 60000)).user; await load(); }) : Promise.resolve(false);
})();
