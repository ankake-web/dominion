const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const http = require('node:http');
const { createAccountHandler } = require('../server/accounts');

function storage() {
  const data = new Map();
  return { enabled: true, get: async (k) => data.get(k) || null,
    put: async (k, v) => { data.set(k, structuredClone(v)); },
    insert: async (k, v) => { if (data.has(k)) return false; data.set(k, structuredClone(v)); return true; },
    del: async (...keys) => { keys.forEach((k) => data.delete(k)); },
    compareAndPut: async (k, r, v) => { if ((data.get(k) || { revision: 0 }).revision !== r) return false; data.set(k, structuredClone(v)); return true; } };
}
function browser(port, saved) {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'https://example.com/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.setTimeout = () => 1; w.clearTimeout = () => {}; w.requestAnimationFrame = () => 1;
  w.AbortSignal = AbortSignal;
  w.fetch = (url, options) => fetch(url, { ...options, headers: { ...options.headers, Origin: 'https://example.com' } });
  if (saved) w.localStorage.setItem('dominion-local-game-v1', saved);
  for (const f of ['cards', 'selections', 'engine', 'cpu', 'store', 'net', 'local-save', 'account', 'audio', 'ui']) {
    w.eval(fs.readFileSync(path.join(__dirname, '../js/' + f + '.js'), 'utf8'));
  }
  w.DOM.resolveServerUrl = () => 'ws://127.0.0.1:' + port + '/ws';
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  return { dom, w, D: w.DOM, UI: w.DOM.UI, doc: w.document,
    click(text) { const el = [...w.document.querySelectorAll('button')].find((b) => b.textContent.trim() === text); assert(el, text); el.click(); },
    input(selector, value) { const el = w.document.querySelector(selector); assert(el, selector); el.value = value; el.dispatchEvent(new w.Event('input', { bubbles: true })); },
    select(selector, value) { const el = w.document.querySelector(selector); assert(el, selector); el.value = value; el.dispatchEvent(new w.Event('change', { bubbles: true })); },
    go(view) { w.DOM.UI.view = view; w.DOM.render(); },
  };
}
async function until(fn) {
  const end = Date.now() + 6000;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert(fn(), '非同期処理が完了する');
}
async function run() {
  const handler = createAccountHandler({ storage: storage(), allowedOrigins: ['https://example.com'] });
  const server = http.createServer(async (req, res) => { await handler(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port, a = browser(port), browsers = [a];
  try {
    a.click('CPUと対戦');
    assert.deepEqual([...a.doc.querySelectorAll('.set-top-seg .seg-btn')].map((e) => e.textContent), ['おすすめ', 'ミックス', '保存済み']);
    assert.equal(a.doc.querySelectorAll('.set-tile').length, 3);
    a.click('この設定で開始');
    assert(a.D.localGame.load());
    a.UI.store.state.players[0].hand = ['chapel', 'estate', 'copper'];
    a.UI.store.dispatch({ type: 'PLAY_ACTION', card: 'chapel' });
    assert.equal(a.UI.store.state.pending.type, 'chapel');
    const saved = a.w.localStorage.getItem('dominion-local-game-v1');
    assert.equal(JSON.parse(saved).state.pending.type, 'chapel');
    const resumed = browser(port, saved); browsers.push(resumed);
    resumed.click('CPU戦の続きから');
    assert.equal(resumed.UI.view, 'game');
    assert.equal(resumed.UI.mode, 'local');
    assert.equal(resumed.UI.store.state.pending.type, 'chapel', '選択待ちもそのまま再開');
    assert(resumed.doc.querySelector('.modal'), '再開後の選択画面が描画される');
    assert.equal(JSON.stringify(resumed.UI.store.state.players[0].hand), JSON.stringify(a.UI.store.state.players[0].hand));
    resumed.w.localStorage.setItem('dominion-local-game-v1', '{broken');
    assert.equal(resumed.D.localGame.load(), null);
    resumed.w.localStorage.setItem('dominion-local-game-v1', saved);
    resumed.D.localGame.save({ state: { ...resumed.UI.store.state, gameOver: true } });
    assert.equal(resumed.D.localGame.load(), null, '終了した対戦の続きを残さない');

    a.go('account');
    a.input('input[name="username"]', 'preset_user');
    a.input('input[name="password"]', 'test-password-12345');
    a.click('この名前で新規登録');
    await until(() => a.D.account.user && !a.D.account.busy);
    assert(a.w.sessionStorage.getItem('dominion-account-session'));
    assert(![...Object.keys(a.w.localStorage)].some((k) => /password|token|session/.test(k)), '認証トークンを永続保存しない');
    a.go('setup'); a.UI.kingdomTab = null; a.D.render(); a.click('ミックス');
    const seaside = [...a.doc.querySelectorAll('.mix-chip')].find((b) => b.textContent.trim() === '海辺'); seaside.click();
    a.select('select[aria-label="抽選から除外するカード"]', 'smithy');
    a.doc.querySelector('[data-kingdom-requirement="cards"]').click();
    a.input('input[aria-label="設定の保存名"]', 'いつもの条件');
    a.click('アカウントに保存');
    await until(() => a.D.account.presets.length === 1 && !a.D.account.busy);
    assert.equal(a.D.account.presets[0].requirements.cards, false);
    assert(a.D.account.presets[0].excluded.includes('smithy'));
    const setId = a.D.account.presets[0].setId;
    a.UI.setup.kingdomSet = 'basic'; a.UI.setup.kingdomRequirements.cards = true; a.UI.setup.kingdomExcluded = [];
    a.click('保存済み'); a.click('いつもの条件' + a.doc.querySelector('.set-tile-desc').textContent);
    assert.equal(a.UI.setup.kingdomSet, setId);
    assert.equal(a.UI.setup.kingdomRequirements.cards, false);
    assert(a.UI.setup.kingdomExcluded.includes('smithy'));
    a.D.account.presets.push({ ...a.D.account.presets[0], id: 'extra_variant', name: '同じ拡張で別の条件',
      requirements: { ...a.D.account.presets[0].requirements, cards: true } });
    a.D.render();
    assert.equal(a.doc.querySelectorAll('.saved-picker .set-tile.on').length, 1, '同じ拡張でも必須条件の違う保存設定を区別する');
    a.D.account.presets.pop();

    a.go('account'); a.click('カードを選んで新しく登録');
    a.input('input[aria-label="カードセットの保存名"]', '固定の10種類');
    for (const id of a.D.KINGDOM) a.select('select[aria-label="王国カードを追加"]', id);
    a.select('select[aria-label="横型カードを追加"]', 'borrow');
    a.click('アカウントに保存');
    await until(() => a.D.account.presets.length === 2 && !a.D.account.busy);
    assert.equal(a.D.parseCustomSet(a.D.account.presets[1].setId).kingdom.length, 10);
    const b = browser(port); browsers.push(b);
    await b.D.account.login('preset_user', 'test-password-12345', false);
    assert.equal(b.D.account.presets.length, 2, '別ブラウザで同じアカウントの2種類の保存を呼び出せる');
    await b.D.account.add({ name: '<img src=x>', setId: 'basic' });
    b.go('account');
    assert(!b.doc.querySelector('img[src="x"]'), '保存名をHTMLとして実行しない');
    await b.D.account.logout();
    await b.D.account.login('other_user', 'test-password-12345', true);
    assert.equal(b.D.account.presets.length, 0);
    await a.D.account.reload();
    assert.equal(a.D.account.presets.length, 3, '別アカウントの保存操作に混ざらない');
    b.w.fetch = async () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; };
    assert.equal(await b.D.account.reload(), false);
    assert(b.D.account.error.includes('サーバに接続できません') && !b.D.account.error.includes('timeout'), '通信エラーは日本語で説明する');
    console.log('設定UI: 3分類・おすすめ3つ・CPU戦再開・選択待ち復元・登録・別端末・条件保存・固定王国・除外・アカウント分離 OK');
  } finally {
    browsers.forEach((b) => b.dom.window.close()); server.close(); server.closeAllConnections();
  }
}
run().catch((e) => { console.error(e); process.exitCode = 1; });
