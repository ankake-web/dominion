const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const D = require('../js/cards');
require('../js/selections');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

async function run() {
  assert.equal(D.STARTER_SETS.length, 3);
  for (const id of ['basic', 'intrigue', 'starter-mix', 'random', 'empires-landmarks', 'mix:basic,seaside:2:ev-adventures']) assert(D.isValidSelectionSet(id));
  for (const id of ['mix:basic,unknown', 'mix:__proto__', 'mix:basic:3:ev-empires', 'mix:basic:2:unknown', 'custom:gold,silver']) assert(!D.isValidSelectionSet(id), id);
  assert.throws(() => D.makeCustomSet([...D.KINGDOM.slice(1), D.KINGDOM[1]]), /10種類/);
  assert.throws(() => D.makeCustomSet(D.KINGDOM, ['borrow', 'expedition', 'mission']), /2種類/);
  const fixed = D.makeCustomSet(D.KINGDOM, ['borrow']);
  assert.deepEqual(D.kingdomForSet(fixed), D.KINGDOM);
  assert.deepEqual(D.landscapesForSet(fixed).events, ['borrow']);
  assert(D.selectionProblem('mix:basic', {}, D.POOLS.basic.slice(0, 20)));
  for (let i = 0; i < 40; i++) assert(!D.kingdomForSet('mix:basic,intrigue', { actions: true, cards: true, buys: true }, ['smithy', 'witch']).some((id) => ['smithy', 'witch'].includes(id)));

  const version = JSON.parse(read('version.json')).version;
  const number = version.slice(1);
  assert(read('sw.js').includes("const VERSION = '" + version + "'"));
  assert(read('js/updates.js').includes("current: '" + version + "'"));
  const html = read('index.html');
  for (const match of html.matchAll(/(?:src|href)="((?:js|css)\/[^"?]+)\?v=(\d+)"/g)) {
    assert.equal(match[2], number); assert(fs.existsSync(path.join(root, match[1])));
  }
  assert(read('.github/workflows/deploy.yml').includes('sw.js version.json _site/'));

  const handlers = {}, requested = [], deleted = [];
  const swContext = { URL, location: { origin: 'https://example.com' }, console,
    self: { addEventListener: (name, fn) => { handlers[name] = fn; }, skipWaiting: async () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => ({ addAll: async (urls) => {
      urls.forEach((url) => { const file = url.split('?')[0].replace(/^\.\//, '') || 'index.html'; assert(fs.existsSync(path.join(root, file)), file + ': 事前保存対象が実在'); });
      requested.push(...urls);
    }, put: async () => {} }), keys: async () => ['other-game-v1', 'dominion-v100', 'dominion-' + version],
      delete: async (key) => { deleted.push(key); return true; }, match: async () => null },
    fetch: async (req, options) => { assert.equal(options.cache, 'no-cache'); return { ok: true, clone: () => ({}) }; },
  };
  vm.runInNewContext(read('sw.js'), swContext);
  let installation;
  handlers.install({ waitUntil: (promise) => { installation = promise; } }); await installation;
  assert(!html.includes('src="js/account.js'), '保留中のアカウント機能は読み込まない');
  assert(!requested.some((url) => url.includes('account.js?v=' + number)));
  assert(!requested.some((url) => url.includes('/asset/ui/')));
  let activation;
  handlers.activate({ waitUntil: (promise) => { activation = promise; } }); await activation;
  assert.deepEqual(deleted, ['dominion-v100'], '他のアプリのキャッシュや現在の版を消さない');
  let response;
  handlers.fetch({ request: { method: 'GET', url: 'https://example.com/js/ui.js' }, respondWith: (p) => { response = p; } });
  await response;

  const dom = new JSDOM('<!doctype html><body></body>');
  const nextVersion = 'v' + (Number(number) + 1);
  let remoteVersion = nextVersion, replaced = '', updateCalls = 0;
  const updateD = { UI: { view: 'home', store: null } };
  const registration = { update: async () => { updateCalls++; } };
  const context = {
    window: { DOM: updateD, addEventListener: () => {} }, document: dom.window.document, URL, AbortSignal, Date,
    navigator: { serviceWorker: { register: async (url, options) => { assert.equal(options.updateViaCache, 'none'); return registration; } } },
    location: { protocol: 'https:', hostname: 'example.com', href: 'https://example.com/', replace: (url) => { replaced = url; } },
    fetch: async (url, options) => { assert.equal(options.cache, 'no-store'); return { ok: true, json: async () => ({ version: remoteVersion }) }; },
  };
  vm.runInNewContext(read('js/updates.js'), context);
  updateD.updates.registration = registration;
  await updateD.updates.check();
  assert.equal(updateD.updates.available, nextVersion);
  assert(dom.window.document.querySelector('#update-notice button'));
  updateD.UI = { view: 'game', store: { state: { gameOver: false } } };
  updateD.updates.render(); assert(!dom.window.document.querySelector('#update-notice'));
  updateD.updates.apply(); assert.equal(replaced, '', '対戦中は再読み込みしない');
  updateD.UI.store.state.gameOver = true;
  updateD.updates.render(); updateD.updates.apply(); assert(replaced.includes('v=' + nextVersion));
  remoteVersion = version; await updateD.updates.check();
  assert.equal(updateD.updates.available, null);
  assert(!dom.window.document.querySelector('#update-notice'));
  assert(updateCalls >= 2);
  dom.window.close();
  console.log('更新・設定検証: 版番号整合・事前保存の実在・キャッシュ再検証・安全な更新・固定王国・除外・旧ID互換 OK');
}
run().catch((e) => { console.error(e); process.exitCode = 1; });
