/* ミックスの必須条件・傾向・UI・サーバ権威を実データで検証。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const WebSocket = require('ws');
const { JSDOM } = require('jsdom');
const D = require('../js/cards'); require('../js/selections');
const { attachGameServer, rooms, roomSnapshot, restoreRoom, __reset } = require('../server/gameServer');
const off = { actions: false, cards: false, buys: false };
const all = 'mix:' + Object.keys(D.MIX_KINGDOM_POOLS).join(',');
const originalRandom = Math.random;
let seed = 349182;
const seeded = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
function verify(cards, opt, excluded = []) {
  assert.equal(cards.length, 10); assert.equal(new Set(cards).size, 10);
  assert(cards.every((c) => !excluded.includes(c)));
  for (const r of D.KINGDOM_REQUIREMENTS) assert(cards.some((c) => D.kingdomCardMeetsRequirement(c, r.key)), r.key);
  if (opt.simple) assert(cards.every((c) => D.kingdomCardProfile(c).simple));
  if (opt.noAttacks) assert(cards.every((c) => !D.kingdomCardProfile(c).attack));
  if (opt.reaction) assert(cards.some((c) => D.kingdomCardProfile(c).reaction));
}
function samplerTests() {
  Math.random = seeded;
  try {
    for (const id of D.SIMPLE_KINGDOM_IDS) assert(D.CARDS[id], id);
    for (const id of ['village', 'smithy', 'moat', 'chapel', 'festival']) assert(D.kingdomCardProfile(id).simple);
    for (const id of ['possession', 'black_market', 'knights', 'castles', 'wizards', 'border_guard', 'baker']) assert(!D.kingdomCardProfile(id).simple, id + ': 特殊処理を除外');
    assert(D.kingdomCardProfile('knights').attack); assert(D.kingdomCardProfile('moat').reaction);
    assert(D.kingdomCardProfile('chapel').trash); assert(D.kingdomCardProfile('priest').trash);
    assert(!D.kingdomCardProfile('bandit').trash); assert(!D.kingdomCardProfile('swindler').trash);
    assert(D.kingdomCardMeetsRequirement('spice_merchant', 'cards'), '全角＋のカード文も必須条件に含める');
    const excluded = ['smithy', 'village', 'witch'];
    for (const mode of ['random', 'balanced']) for (let i = 0; i < 40; i++) {
      const opt = { mode, simple: !!(i & 1), noAttacks: !!(i & 2), reaction: !!(i & 4), draw: 'high' };
      verify(D.kingdomForSet(all, {}, excluded, opt), opt, excluded);
    }
    assert(D.selectionProblem('mix:seaside', {}, [], { simple: true }));
    assert(D.selectionProblem('mix:guilds', off, [], { reaction: true }));
    assert.throws(() => D.kingdomForSet('mix:guilds', off, [], { reaction: true }), /リアクション/);
    const noVillages = D.kingdomPoolForSet(all).filter((c) => D.kingdomCardMeetsRequirement(c, 'actions'));
    assert.throws(() => D.kingdomForSet(all, {}, noVillages, { mode: 'random' }), /必須条件/);
    assert.deepEqual(D.kingdomForSet('basic', {}, [], { simple: true, noAttacks: true }), D.KINGDOM, '固定セットは変更しない');
    for (const constant of [0, 0.999999999]) { Math.random = () => constant; verify(D.kingdomForSet(all, {}, [], { mode: 'random', simple: true, reaction: true }), { simple: true, reaction: true }); }
    Math.random = seeded;
    // 11候補から10種を均等抽選。特定の候補順を優遇しない。
    const pool = D.kingdomPoolForSet('mix:basic'), chosen = pool.slice(0, 11), excludedRest = pool.filter((c) => !chosen.includes(c));
    const omitted = Object.fromEntries(chosen.map((c) => [c, 0]));
    for (let i = 0; i < 2200; i++) {
      const cards = D.kingdomForSet('mix:basic', off, excludedRest, { mode: 'random' });
      omitted[chosen.find((c) => !cards.includes(c))]++;
    }
    for (const count of Object.values(omitted)) assert(count > 145 && count < 255, '完全ランダムの候補順による偏りを防ぐ');
    // 条件付き抽選も全ての合法な組合せを取りこぼさない。
    const tiny = ['village','smithy','market','festival','laboratory','chapel','moat','cellar','militia','witch','gardens','workshop'];
    const tinyExcluded = pool.filter((c) => !tiny.includes(c)), expected = new Set(), observed = new Set();
    for (let i = 0; i < tiny.length; i++) for (let j = i + 1; j < tiny.length; j++) {
      const cards = tiny.filter((c, k) => k !== i && k !== j);
      if (D.KINGDOM_REQUIREMENTS.every((r) => cards.some((c) => D.kingdomCardMeetsRequirement(c, r.key)))) expected.add(cards.slice().sort().join(','));
    }
    for (let i = 0; i < 1600; i++) observed.add(D.kingdomForSet('mix:basic', {}, tinyExcluded, { mode: 'random' }).slice().sort().join(','));
    assert.deepEqual(observed, expected);
    const means = {};
    for (const f of D.MIX_DETAIL_FIELDS) {
      const avg = (level) => {
        let sum = 0;
        for (let i = 0; i < 90; i++) sum += D.kingdomForSet(all, {}, [], { mode: 'random', [f.key]: level }).filter((c) => D.kingdomCardProfile(c)[f.key]).length;
        return sum / 90;
      };
      const low = avg('low'), high = avg('high'); assert(high > low + 1.5, f.key + ': 多めが少なめより実際に増える');
      means[f.key] = { low: +low.toFixed(2), high: +high.toFixed(2) };
    }
    const costAvg = (cost) => {
      let sum = 0; for (let i = 0; i < 90; i++) sum += D.kingdomForSet(all, {}, [], { cost }).reduce((n, c) => n + D.kingdomCardProfile(c).cost, 0) / 10;
      return sum / 90;
    };
    assert(costAvg('high') > costAvg('low') + 1, '高めは安めより平均コストが高い');
    const balanceLoss = (mode) => {
      let sum = 0;
      for (let i = 0; i < 100; i++) {
        const cards = D.kingdomForSet(all, {}, [], { mode }), costs = cards.map((c) => D.kingdomCardProfile(c).cost);
        sum += (costs.filter((c) => c <= 3).length - 3) ** 2 + (costs.filter((c) => c >= 4 && c <= 5).length - 5) ** 2 + (costs.filter((c) => c >= 6).length - 2) ** 2;
      }
      return sum;
    };
    assert(balanceLoss('balanced') < balanceLoss('random'), 'バランス重視はコスト帯が偏りにくい');
    console.log('ミックス抽選: 必須/除外・シンプル・妨害なし・リアクション・等確率・傾向・コスト OK ' + JSON.stringify(means));
  } finally { Math.random = originalRandom; }
}
function uiTests() {
  const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window; w.setTimeout = () => 1; w.clearTimeout = () => {}; w.requestAnimationFrame = () => 1;
  for (const f of ['cards','selections','engine','cpu','store','net','audio','ui']) w.eval(fs.readFileSync(path.join(__dirname,'../js/'+f+'.js'),'utf8'));
  w.document.dispatchEvent(new w.Event('DOMContentLoaded')); const U = w.DOM.UI;
  const render = () => w.DOM.render(), field = key => w.document.querySelector('[data-mix-option="'+key+'"]');
  const change = (key, value) => { const el = field(key); if (el.type === 'checkbox') el.checked = value; else el.value = value; el.dispatchEvent(new w.Event('change')); };
  try {
    U.view = 'setup'; U.setup.kingdomSet = 'mix:basic,intrigue'; render();
    assert(!w.document.querySelector('.mix-details').open, '詳細設定は初期は閉じる');
    const details = w.document.querySelector('.mix-details'); details.open = true; details.dispatchEvent(new w.Event('toggle'));
    change('simple', true); assert(w.document.querySelector('.mix-details').open, '変更後も詳細を開いたまま');
    change('mode', 'random'); change('noAttacks', true); change('reaction', true); change('draw','high');
    assert(field('attack').disabled);
    assert([...w.document.querySelectorAll('[data-kingdom-requirement]')].every((e) => e.checked), '完全ランダムへ変えても必須チェックを維持');
    [...w.document.querySelectorAll('button')].find((e)=>e.textContent==='この設定で開始').click();
    const local = U.store.state.kingdom;
    assert(local.every((c)=>w.DOM.kingdomCardProfile(c).simple && !w.DOM.kingdomCardProfile(c).attack));
    assert(local.some((c)=>w.DOM.kingdomCardProfile(c).reaction));
    U.view='setup'; U.setup.kingdomSet='mix:guilds'; render();
    assert([...w.document.querySelectorAll('button')].find((e)=>e.textContent==='この設定で開始').disabled);
    assert(w.document.querySelector('[role="alert"]'));
    const sent=[]; U.netClient={send:m=>sent.push(m)}; U.view='lobby'; U.isHost=true;
    U.lobby={kingdomSet:'mix:basic,intrigue',kingdomRequirements:{},kingdomOptions:{mode:'random',simple:true},players:[],cpuCount:1,maxCpu:3,cpuLevel:'normal',canStart:true}; render();
    change('gain','high'); assert.equal(sent.at(-1).kingdomOptions.gain,'high');
    U.isHost=false; render(); assert([...w.document.querySelectorAll('[data-mix-option]')].every((e)=>e.disabled));
    console.log('ミックスUI: 折り畳み・開いたまま変更・必須維持・開始可否・CPU戦・ホスト送信・ゲスト読取専用 OK');
  } finally { dom.window.close(); }
}
function client(url) {
  const ws = new WebSocket(url), inbox = []; let cursor = 0;
  ws.on('message',data=>inbox.push(JSON.parse(String(data))));
  return { ws, open:()=>ws.readyState===WebSocket.OPEN ? Promise.resolve() : new Promise((r,j)=>{ws.on('open',r);ws.on('error',j);}),send:m=>ws.send(JSON.stringify(m)),
    async wait(pred) { const until = Date.now()+4000; while(Date.now()<until) { for(let i=cursor;i<inbox.length;i++) if(pred(inbox[i])){cursor=i+1;return inbox[i];} await new Promise(r=>setTimeout(r,10)); } throw Error('WS timeout'); } };
}
async function serverTests() {
  const httpServer = http.createServer(); const wss = attachGameServer(httpServer,{cpuStepMs:100000,heartbeatMs:100000,startActive:0});
  await new Promise(r=>httpServer.listen(0,'127.0.0.1',r)); const url='ws://127.0.0.1:'+httpServer.address().port+'/ws';
  const host=client(url),guest=client(url);
  try {
    await host.open(); host.send({t:'create',name:'検証ホスト'}); const joined=await host.wait(m=>m.t==='joined');
    await guest.open(); guest.send({t:'join',code:joined.code,name:'検証ゲスト'}); await guest.wait(m=>m.t==='joined');
    const options = D.normalizeMixOptions({mode:'random',simple:true,noAttacks:true,reaction:true,draw:'high',cost:'low'});
    host.send({t:'setConfig',kingdomSet:'mix:basic,intrigue',kingdomOptions:options,kingdomExcluded:['smithy']});
    const lobby=await guest.wait(m=>m.t==='lobby'&&m.kingdomOptions.reaction); assert.deepEqual(lobby.kingdomOptions,options); assert(lobby.canStart);
    guest.send({t:'setConfig',kingdomOptions:{simple:false}}); await new Promise(r=>setTimeout(r,20)); assert(rooms.get(joined.code).kingdomOptions.simple);
    const snap=roomSnapshot(rooms.get(joined.code)); assert.deepEqual(snap.kingdomOptions,options);
    const copy={...snap,code:'9876',members:[]}; restoreRoom(copy); assert.deepEqual(rooms.get('9876').kingdomOptions,options);
    const old={...snap,code:'9875',members:[]}; delete old.kingdomOptions; restoreRoom(old); assert.equal(rooms.get('9875').kingdomOptions.mode,'random');
    host.send({t:'setConfig',kingdomSet:'mix:guilds'}); const bad=await host.wait(m=>m.t==='lobby'&&m.kingdomSet==='mix:guilds'); assert(!bad.canStart);
    host.send({t:'start'}); await host.wait(m=>m.t==='error'); assert(!rooms.get(joined.code).started);
    host.send({t:'setConfig',kingdomSet:'mix:basic,intrigue'}); await host.wait(m=>m.t==='lobby'&&m.canStart);
    host.send({t:'start'}); await host.wait(m=>m.t==='started'); await guest.wait(m=>m.t==='started');
    verify(rooms.get(joined.code).state.kingdom,options,['smithy']);
    console.log('ミックスサーバ: 同期・ホスト限定・スナップショット/旧版互換・不可能条件拒否・開始時の条件厳守 OK');
  } finally {
    host.ws.terminate();guest.ws.terminate();__reset();for(const s of wss.clients)s.terminate();wss.close();await new Promise(r=>httpServer.close(r));
  }
}
(async()=>{samplerTests();uiTests();await serverTests();})().catch(e=>{Math.random=originalRandom;console.error(e);process.exitCode=1;});
