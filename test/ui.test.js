/* UI 統合テスト（jsdom）— 新UI（設定/遊び方/一覧/拡大/CPU/多人数）
   使い方: node test/ui.test.js
*/
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = '<!DOCTYPE html><html><body><div id="app"></div></body></html>';
const dom = new JSDOM(html, { url: 'https://example.com/', runScripts: 'outside-only', pretendToBeVisual: true });
const win = dom.window;

// タイマーをモック（CPU自動進行を手動でポンプするため）
const timers = [];
let timerId = 1;
win.setTimeout = (fn) => { const id = timerId++; timers.push({ id, fn }); return id; };
win.clearTimeout = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
function pump(max) { let n = 0; while (timers.length && n < (max || 3000)) { timers.shift().fn(); n++; } return n; }

let runtimeError = null;
win.addEventListener('error', (e) => { runtimeError = e.error || e.message; });
function load(f) { win.eval(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')); }
['js/cards.js', 'js/selections.js', 'js/engine.js', 'js/cpu.js', 'js/store.js', 'js/net.js', 'js/audio.js', 'js/ui.js'].forEach(load);
win.document.dispatchEvent(new win.Event('DOMContentLoaded'));

const doc = win.document;
const DOM = win.DOM;
const UI = DOM.UI;
let pass = 0, fail = 0;
function ok(c, m) { if (c) pass++; else { fail++; console.log('  ✗ FAIL: ' + m); } }
function $(s) { return doc.querySelector(s); }
function $all(s) { return Array.from(doc.querySelectorAll(s)); }
function byText(sel, t) { return $all(sel).find((e) => e.textContent.trim() === t); }
function clickText(sel, t) { const el = byText(sel, t); if (!el) throw new Error('要素なし: ' + sel + '=' + t); el.click(); }
function clickContains(sel, t) { const el = $all(sel).find((e) => e.textContent.includes(t)); if (!el) throw new Error('要素なし(部分): ' + sel + '=' + t); el.click(); }
function setState(s) { UI.store.state = s; DOM.render(); timers.length = 0; }
function go(v) { UI.view = v; UI.sheet = null; DOM.render(); timers.length = 0; }

try {
  console.log('=== ホームメニュー ===');
  ok($('.home h1').textContent === 'Dominion', 'タイトル');
  ok(byText('button', 'CPUと対戦'), 'CPU対戦ボタン');
  ok(byText('button', 'オンラインで対戦'), 'オンライン対戦ボタン');
  ok(!byText('button', '1台で2人プレイ（クイック）'), '1台プレイは廃止');
  ok(byText('button', '📖 遊び方'), '遊び方ボタン');
  ok(byText('button', '🃏 カード一覧'), 'カード一覧ボタン');

  console.log('=== 遊び方画面 ===');
  clickText('button', '📖 遊び方');
  ok($('.rules'), '遊び方表示');
  ok(doc.body.textContent.includes('目的') && doc.body.textContent.includes('ターンの流れ'), 'ルール内容');
  clickText('button', '← 戻る');
  ok($('.home h1'), 'ホームへ戻る');

  console.log('=== カード一覧 → 拡大 ===');
  clickText('button', '🃏 カード一覧');
  ok($('.cardlist-grid'), 'カード一覧グリッド');
  ok($all('.cardlist-grid .card').length >= 17, '17枚以上表示: ' + $all('.cardlist-grid .card').length);
  byText('.cardlist-grid .card .cname', '村').closest('.card').click();
  ok($('.zoom-img'), '拡大画像');
  ok($('.zoom-name').textContent === '村', '拡大: カード名');
  ok($('.zoom-text').textContent.includes('アクション'), '拡大: 効果テキスト');
  clickText('.sheet-close', '✕'); // 右上の常時表示✕で閉じる（下部「とじる」は廃止）
  ok(!$('.sheet'), '✕でカード説明が閉じる');
  clickText('button', '← 戻る');

  console.log('=== 設定画面（人数・CPU） ===');
  clickText('button', 'CPUと対戦');
  ok($('.setup'), '設定画面');
  ok(byText('.seg-btn', '3人'), '人数セグメント');
  // デフォルトは 人間 vs CPU
  ok(UI.setup.seats.length === 2 && UI.setup.seats[1].type === 'cpu', 'デフォルト: 2人目がCPU');
  clickText('button', 'この設定で開始');
  ok(UI.view === 'game' && UI.store, 'ゲーム開始');
  let st = UI.store.state;
  ok(st.players.length === 2 && st.players[1].isCpu === true, '人間vsCPU構成');
  ok(st.players[0].isCpu === false, '席0は人間');

  console.log('=== 盤面の構造（種類別サプライ・手札グループ・他プレイヤー） ===');
  st = UI.store.state;
  st.turn = { active: 0, phase: 'action', actions: 1, buys: 1, coins: 0 };
  st.players[0].hand = ['village', 'smithy', 'copper', 'copper', 'estate'];
  st.players[0].deck = ['gold', 'silver', 'copper', 'copper', 'copper'];
  setState(st);
  ok($all('.supply-section').length === 3, 'サプライ3セクション（財宝/勝利点/王国）');
  ok($('.supply-grid.big'), '王国は大きいグリッド');
  ok($('.supply-grid.small'), '財宝/勝利点は小さいグリッド');
  ok($('.hand-cards.big'), 'アクションの手札グループ');
  ok($('.hand-cards.small'), '財宝/勝利点の手札グループ');
  ok($('.others .opp-chip'), '他プレイヤー表示');
  // 重ねバッジ（銅貨×2）
  ok($all('.count-badge').some((b) => b.textContent.includes('×2')), '同カードは×2バッジ');

  console.log('=== アクセシビリティ：クリックできるカード/山は role=button＋aria-label＋キーボード操作可 ===');
  {
    const handCard = $('.hand-cards .card');
    ok(handCard && handCard.getAttribute('role') === 'button' && (handCard.getAttribute('aria-label') || '').length > 0,
      '手札カードに role=button と aria-label がある（実 ' + (handCard && handCard.getAttribute('aria-label')) + '）');
    ok(handCard && handCard.getAttribute('tabindex') === '0', '手札カードは tabindex=0（キーボード到達可）');
    const pile = $('.supply-grid.big .pile') || $('.pile');
    ok(pile && pile.getAttribute('role') === 'button' && /コスト|残り/.test(pile.getAttribute('aria-label') || ''),
      'サプライの山に role=button と説明的 aria-label がある（実 ' + (pile && pile.getAttribute('aria-label')) + '）');
    // Enter キーで手札カードのタップが発火する（onHandTap 経由で拡大シートが開く）
    if (handCard) { handCard.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); }
    ok(!runtimeError, 'カードの Enter キー操作で例外が出ない');
  }

  console.log('=== アクション: 村をタップ→拡大→使う ===');
  byText('.hand-cards.big .card .cname', '村').closest('.card').click();
  ok($('.zoom-name').textContent === '村', '村の拡大表示');
  ok(byText('.sheet .btn', '使う'), '使うボタン');
  clickText('.sheet .btn', '使う');
  ok(UI.store.state.turn.actions === 2, '村で+2アクション: ' + UI.store.state.turn.actions);
  ok(UI.store.state.players[0].inPlay.includes('village'), '村が場に');

  console.log('=== 購入フェーズ → 銀貨購入 ===');
  clickText('.actions-bar button', '購入フェーズへ ▶');
  // 村を引いてアクションがまだ使えるので、購入フェーズ移行に確認ダイアログが出る
  ok(byText('.confirm-modal .btn', '購入フェーズへ進む'), 'アクションが使えるのに購入フェーズへ→確認が出る');
  ok(UI.store.state.turn.phase === 'action', '確認中はまだアクションフェーズ');
  byText('.confirm-modal .btn', '購入フェーズへ進む').click(); // 進む
  ok(UI.store.state.turn.phase === 'buy', '確認OKで購入フェーズへ');
  clickText('.actions-bar button', '財宝を全部出す');
  st = UI.store.state; st.turn.coins = 6; st.turn.buys = 1; setState(st);
  byText('.supply-grid .pile .pname', '銀貨').closest('.pile').click();
  ok($('.zoom-img'), 'サプライも拡大表示');
  clickContains('.sheet .btn', '購入する');
  ok(UI.store.state.players[0].discard.includes('silver'), '銀貨購入');

  console.log('=== CPUの自動進行 ===');
  // 人間(0)がターンを終える → CPU(1)が自動で1ターン進める
  timers.length = 0;
  clickText('.actions-bar button', 'ターンを終える');
  ok(UI.store.state.turn.active === 1, 'CPUの手番に');
  ok(UI._cpuTimer || timers.length > 0, 'CPUの自動処理が予約された');
  const pumped = pump(3000);
  ok(pumped > 0, 'CPUが手を進めた（' + pumped + '手）');
  ok(UI.store.state.gameOver || UI.store.state.turn.active === 0, 'CPUのターンが終わり人間に戻る/または終了');
  ok(UI.store.state.players[1].turns >= 1, 'CPUが1ターン消化');

  console.log('=== 3人ゲーム（人間1 + CPU2） ===');
  go('home');
  clickText('button', 'CPUと対戦');
  clickText('.seg-btn', '3人');
  ok(UI.setup.seats.length === 3, '3人に拡張');
  clickText('button', 'この設定で開始');
  ok(UI.store.state.players.length === 3, '3人で開始');
  ok(UI.store.state.supply.curse === 20 && UI.store.state.supply.province === 12, '3人のサプライ枚数');
  ok($all('.others .opp-chip').length === 2, '他プレイヤー2人表示');
  timers.length = 0;

  console.log('=== 工房モーダル（人間） ===');
  st = UI.store.state;
  st.turn = { active: 0, phase: 'action', actions: 1, buys: 1, coins: 0 };
  st.pending = null;
  st.players[0].isCpu = false;
  st.players[0].hand = ['workshop', 'copper', 'copper', 'copper', 'estate'];
  UI.localViewer = 0;
  setState(st);
  byText('.hand-cards.big .card .cname', '工房').closest('.card').click();
  clickText('.sheet .btn', '使う');
  ok($('.modal') && $('.modal h3').textContent.includes('工房'), '工房モーダル');
  clickContains('.modal .card', '村');
  // タップ→拡大確認→「獲得するを確定」で初めて獲得
  ok($('.pickzoom'), '獲得カードの拡大確認が出る');
  clickContains('.pickzoom-actions .btn', '獲得する');
  ok(UI.store.state.players[0].discard.includes('village'), '工房で村を獲得');

  console.log('=== 民兵→相手CPUの対応も自動 ===');
  st = UI.store.state;
  st.turn = { active: 0, phase: 'action', actions: 1, buys: 1, coins: 0 };
  st.pending = null;
  st.players[0].hand = ['militia', 'copper', 'copper'];
  st.players[1].hand = ['copper', 'copper', 'silver', 'estate', 'duchy']; // CPU 5枚
  st.players[2].hand = ['gold', 'gold', 'estate', 'estate', 'copper'];    // CPU 5枚
  setState(st);
  byText('.hand-cards.big .card .cname', '民兵').closest('.card').click();
  clickText('.sheet .btn', '使う');
  ok(UI.store.state.pending && UI.store.state.pending.type === 'militia', '民兵で相手が選択待ち');
  // 相手はCPUなので自動で捨てる
  const m = pump(50);
  ok(UI.store.state.pending === null, 'CPU2人が自動で対応完了');
  ok(UI.store.state.players[1].hand.length === 3 && UI.store.state.players[2].hand.length === 3, '両CPUが3枚に');

  // 以降は2人ローカル戦を前提にするため、クリーンな2人ゲームに作り直す
  go('home');
  clickText('button', 'CPUと対戦');
  clickText('.seg-btn', '2人');
  clickText('button', 'この設定で開始');
  ok(UI.store.state.players.length === 2, '2人ゲームに作り直し');

  console.log('=== アクション0枚なら自動で購入フェーズへ ===');
  st = UI.store.state;
  st.turn = { active: 0, phase: 'action', actions: 1, buys: 1, coins: 0 };
  st.pending = null;
  st.players[0].isCpu = false;
  st.players[0].hand = ['copper', 'copper', 'estate']; // アクション無し
  UI.localViewer = 0;
  setState(st); // setState は render 後にタイマー配列を消すので、予約フラグを解除してから再render
  UI._autoSkipTimer = null;
  DOM.render(); // 自動スキップの予約が入る
  pump(5);
  ok(UI.store.state.turn.phase === 'buy', 'アクション0枚は自動で購入フェーズへ: ' + UI.store.state.turn.phase);

  console.log('=== 手札のサプライ外カード（闇市場獲得等）も手札に描画される ===');
  {
    const K = ['cellar', 'moat', 'village', 'workshop', 'smithy', 'remodel', 'market', 'mine', 'militia', 'laboratory'];
    const sx = DOM.engine.createInitialState(['あなた', '相手'], K, { startActive: 0 });
    UI.mode = 'local'; UI.localViewer = 0;
    sx.turn = { active: 0, phase: 'action', actions: 1, buys: 1, coins: 0 };
    sx.players[0].isCpu = false;
    sx.players[0].hand = ['witch', 'copper', 'estate']; // witch は王国(K)外＝SUPPLY_ORDER に無いサプライ外カード
    go('game'); setState(sx); UI._autoSkipTimer = null;
    ok(!runtimeError, 'サプライ外カードを含む手札で描画エラーなし');
    const names = $all('.hand-cards .card .cname').map((e) => e.textContent);
    ok(names.includes('魔女'), '王国外カード(魔女)が手札に描画される（handGroups から脱落しない）: ' + names.join(','));
  }

  console.log('=== 手札ヘッダに勝利点表示 ===');
  ok(/｜\d+点/.test($('[data-self-pile]').textContent), 'VP合計が表示される: ' + $('[data-self-pile]').textContent);

  console.log('=== ログ全履歴モーダル ===');
  $('.log').click();
  ok($('.log-history'), 'ログタップで全履歴モーダル');
  clickText('.modal .btn', 'とじる');
  ok(!$('.log-history'), 'とじるで閉じる');

  console.log('=== 買い忘れ防止: 財宝/コインを残したターン終了に確認 ===');
  st = UI.store.state;
  st.turn = { active: 1, phase: 'buy', actions: 0, buys: 1, coins: 0 };
  st.players[1].hand = ['copper', 'copper'];
  st.players[1].isCpu = false; // 人間として操作（actions-barを出す）
  UI.localViewer = 1; // 席1視点で「ターンを終える」が出る
  setState(st);
  clickText('.actions-bar button', 'ターンを終える');
  ok($('.confirm-modal') && doc.body.textContent.includes('財宝'), '財宝が手札に残っていると確認が出る');
  ok(UI.store.state.turn.active === 1, '確認中はターン継続');
  clickText('.confirm-modal .btn', 'ターンを終える');
  ok(UI.store.state.turn.active === 0, '確認OKでターン終了');
  st = UI.store.state;
  st.turn = { active: 1, phase: 'buy', actions: 0, buys: 1, coins: 5 };
  st.players[1].hand = [];
  UI.localViewer = 1;
  setState(st);
  clickText('.actions-bar button', 'ターンを終える');
  ok($('.confirm-modal') && doc.body.textContent.includes('コイン'), 'コインを残すと確認が出る');
  clickText('.confirm-modal .btn', '戻る');
  ok(!$('.confirm-modal') && UI.store.state.turn.active === 1, '「戻る」で対戦継続');
  st = UI.store.state;
  st.turn.coins = 1; st.turn.buys = 0;
  setState(st);
  clickText('.actions-bar button', 'ターンを終える');
  ok(UI.store.state.turn.active === 0, '購入済み(buys=0)なら確認なしで終了');

  console.log('=== 勝敗画面 ===');
  st = UI.store.state;
  st.gameOver = true;
  st.result = {
    scores: [
      { name: 'P1', vp: 12, turns: 8, vpCards: { province: 2 } },
      { name: 'P2', vp: 9, turns: 8, vpCards: { duchy: 3 } },
    ],
    winners: [0], reason: '属州の山が尽きた',
  };
  setState(st);
  ok($('.result') && $('.result h1').textContent.includes('勝ち'), '勝敗画面');
  ok($all('.score-row').length === 2, '2人のスコア');
  ok(byText('.result .btn', 'もう一度（同設定）'), '再戦ボタン');
  ok($all('.vbd').length === 2 && doc.body.textContent.includes('属州×2'), '点数の内訳（属州×2など）');

  console.log('=== 勝敗画面（オンライン）: ホストに再戦ボタン ===');
  let rematchSent = null;
  UI.mode = 'online'; UI.isHost = true;
  UI.netClient = { send: (m) => { rematchSent = m; }, close: () => {}, isOpen: () => true, setOnClose: () => {} };
  DOM.render();
  ok(byText('.result .btn', 'もう一度（同じメンバー）'), 'オンライン: ホストに再戦ボタン');
  byText('.result .btn', 'もう一度（同じメンバー）').click();
  ok(rematchSent && rematchSent.t === 'rematch', '再戦要求がサーバへ送られる');
  UI.isHost = false;
  DOM.render();
  ok(!byText('.result .btn', 'もう一度（同じメンバー）') && doc.body.textContent.includes('再戦できます'), 'ゲストには案内のみ');
  UI.mode = 'local'; UI.netClient = null; UI.isHost = false;

  console.log('=== ゲーム中にTOPへ戻る ===');
  go('setup');
  clickText('button', 'この設定で開始');
  ok($('.board') && $('.menu-btn'), '盤面にメニュー(ハンバーガー)ボタンがある');
  $('.menu-btn').click(); // メニューを開く
  clickContains('.top-menu .menu-item', 'TOPに戻る');
  ok($('.confirm-modal'), '確認ダイアログ表示');
  clickText('.confirm-modal .btn', '戻る');
  ok(!$('.confirm-modal'), '「戻る」で閉じる・対戦継続');
  $('.menu-btn').click();
  clickContains('.top-menu .menu-item', 'TOPに戻る');
  clickText('.confirm-modal .btn', 'TOPに戻る');
  ok(UI.view === 'home' && $('.home h1'), 'TOPに戻った');

  // 回帰: 出荷している CARD_SETS は必ずセット選択画面から選べること。
  //   kind:'standard' の拡張セットを「拡張」分類に出し忘れると、海辺/帝国等の固定10種が
  //   画面から到達できなくなる（実際に一度そうなっていた）。id ごとに描画して選択済み表示が出るか検証。
  console.log('=== 王国の入口はおすすめ・ミックス・保存済み、固定おすすめは3種類 ===');
  {
    UI.view = 'setup'; UI.kingdomTab = 'recommend'; UI.setup.kingdomSet = 'basic'; DOM.render();
    ok($all('.set-top-seg .seg-btn').map((b) => b.textContent).join(',') === 'おすすめ,ミックス,保存済み', '入口は3つ');
    ok($all('.set-tile-name').map((b) => b.textContent).join(',') === '基本王国セット,陰謀セット,初心者ミックスセット', 'おすすめは指定の3つ');
    clickText('.set-top-seg .seg-btn', 'ミックス');
    ok(Object.values(DOM.MIX_KINGDOM_POOLS).every((name) => $all('.mix-chip').some((b) => b.textContent.includes(name))), '全拡張をミックスから選べる');
    UI.kingdomTab = null; UI.setup.kingdomSet = 'basic'; UI.view = 'home'; DOM.render();
  }

  console.log('=== カード一覧の検索 ===');
  {
    UI._listReturn = 'home';
    go('cardList');
    ok($('.card-search-input'), '検索欄がある');
    const typeQ = (v) => { const i = $('.card-search-input'); i.value = v; i.dispatchEvent(new win.Event('input')); };
    typeQ('ティアラ');
    ok($all('.cardlist-grid .card').length === 1, 'カード名で1枚に絞られる（実 ' + $all('.cardlist-grid .card').length + '）');
    ok(doc.body.textContent.includes('ティアラ'), '結果にティアラが出る');
    typeQ('aqueduct');
    ok($all('.landmark-mini').length === 1 && $all('.cardlist-grid .card').length === 0,
      '横型（ランドマーク）も英語idで検索できる（実 横型' + $all('.landmark-mini').length + '/縦型' + $all('.cardlist-grid .card').length + '）');
    typeQ('アタック');
    ok($all('.cardlist-grid .card').length > 10, '種別で複数ヒット（実 ' + $all('.cardlist-grid .card').length + '）');
    typeQ('繁栄');
    ok(doc.body.textContent.includes('王国カード（繁栄'), '拡張名でその群がまるごと出る');
    typeQ('そんなカードはない');
    ok(doc.body.textContent.includes('見つかりません'), '該当なしの案内が出る');
    $('.card-search-clear').click();
    ok(!UI.cardSearch && $all('.cardlist-grid .card').length > 100, 'クリアで全件に戻る（実 ' + $all('.cardlist-grid .card').length + '）');

    // 回帰【日本語入力(IME)】: 変換中に render() で <input> を作り直すと未確定文字列が壊れる
    //   （「むら」と打つと「むむら村」になり0件）。変換中は再描画せず、確定(compositionend)で描き直す。
    const inp = $('.card-search-input');
    inp.dispatchEvent(new win.Event('compositionstart'));
    inp.value = 'むら'; inp.dispatchEvent(new win.Event('input'));
    ok($('.card-search-input') === inp, '変換中は入力欄を作り直さない（同じ要素のまま＝IMEが壊れない）');
    ok(UI._imeComposing === true, '変換中フラグが立つ');
    inp.value = '村'; inp.dispatchEvent(new win.Event('compositionend'));
    ok(UI._imeComposing === false && UI.cardSearch === '村', '確定で変換中フラグが降り、検索語が入る');
    ok($all('.cardlist-grid .card').length >= 1, '確定したら絞り込みが走る（実 ' + $all('.cardlist-grid .card').length + '）');

    // 回帰【フォーカス】: カードを拡大している間は検索欄にフォーカスを引き戻さない
    //   （引き戻すとスマホのキーボードが開き直して画面の半分が隠れる）。
    UI._searchActive = true; DOM.render();
    byText('.cardlist-grid .card .cname', '村').closest('.card').click();
    ok(UI.sheet && UI._searchActive === false, 'カードを開いたら検索欄の「入力中」は解除される');
    ok(doc.activeElement !== $('.card-search-input'), '拡大中は検索欄にフォーカスが戻らない');
    UI.sheet = null; UI.cardSearch = ''; UI._searchActive = false; DOM.render();
  }

  console.log('=== 終局後：全員のデッキを確認できる ===');
  {
    // 直前のテストで TOP に戻り store が破棄されているので、対戦を作り直す
    go('home');
    clickText('button', 'CPUと対戦');
    clickText('.seg-btn', '2人');
    clickText('button', 'この設定で開始');
    timers.length = 0;
    st = UI.store.state;
    st.gameOver = true;
    st.result = {
      scores: [
        { name: 'P1', vp: 12, turns: 8, vpCards: { province: 2 }, deckCards: { copper: 7, estate: 3, province: 2, village: 1 }, deckSize: 13 },
        { name: 'P2', vp: 9, turns: 8, vpCards: { duchy: 3 }, deckCards: { copper: 7, duchy: 3 }, deckSize: 10 },
      ],
      winners: [0], reason: '属州の山が尽きた',
    };
    setState(st);
    ok($all('.deck-view-btn').length === 2, '各プレイヤーに「デッキを見る」ボタン');
    $all('.deck-view-btn')[0].click();
    ok($('.deck-modal'), 'デッキ確認モーダルが開く');
    ok($('.deck-modal h3').textContent.includes('13枚'), '合計枚数を出す（実 ' + $('.deck-modal h3').textContent + '）');
    ok($all('.deck-grid .card').length === 4, '種類ぶんのカードを表示（実 ' + $all('.deck-grid .card').length + '）');
    byText('.deck-modal .mix-chip', 'P2').click();
    ok($('.deck-modal h3').textContent.includes('P2') && $('.deck-modal h3').textContent.includes('10枚'), '相手のデッキに切り替えられる');
    clickText('.deck-modal .btn', 'とじる');
    ok(!$('.deck-modal'), '閉じられる');
  }

  console.log('=== 1手もどす: LocalStore の履歴（人間の操作だけを戻り地点にする）===');
  {
    const s0 = DOM.engine.createInitialState(['A', 'B'], DOM.KINGDOM, { startActive: 0 });
    const store = DOM.LocalStore(s0);
    ok(!store.canUndo(0), '履歴が空なら戻せない');
    store.dispatch({ type: 'END_ACTION_PHASE' }, { undoSeat: 0 });
    ok(store.canUndo(0), '自分の操作は戻り地点になる');
    ok(!store.canUndo(1), '他人の操作の前には戻れない（覗き見防止）');
    store.dispatch({ type: 'BUY', card: 'copper' }); // CPU/自動相当＝戻り地点を積まない
    ok(store.canUndo(0), 'CPU・自動処理は戻り地点を作らない');
    ok(store.undo(0) === true && store.state === s0, '自分の直前の操作の前まで戻る（間の自動処理ごと巻き戻る）');
    ok(!store.canUndo(0), '戻したら履歴を1つ消費する');
    store.dispatch({ type: 'END_ACTION_PHASE' }, { undoSeat: 0 });
    store.dispatch({ type: 'NEW_GAME', players: ['A', 'B'], kingdom: DOM.KINGDOM });
    ok(!store.canUndo(0), '新しいゲームを始めたら前のゲームへは戻れない');
  }

  console.log('=== 1手もどす（初心者モード・盤面）===');
  {
    go('home');
    clickText('button', 'CPUと対戦');
    clickText('.seg-btn', '2人');
    clickText('button', 'この設定で開始');
    timers.length = 0;
    const wasBeginner = UI.beginner;
    UI.beginner = true;
    st = UI.store.state;
    st.turn = { active: 0, phase: 'action', actions: 1, buys: 1, coins: 0 };
    st.pending = null;
    st.players[0].isCpu = false;
    st.players[0].hand = ['village', 'copper', 'copper', 'estate', 'estate'];
    UI.localViewer = 0;
    setState(st);
    UI.store.clearUndo(); // setState は履歴を通らないので、ここから測る
    DOM.render();
    ok(!$('.undo-btn'), 'まだ自分で操作していないので「1手もどす」は出ない');
    const handBefore = UI.store.state.players[0].hand.slice().sort().join(',');
    byText('.hand-cards.big .card .cname', '村').closest('.card').click();
    clickText('.sheet .btn', '使う');
    ok(UI.store.state.players[0].inPlay.includes('village'), '（前提）村を使った');
    ok($('.undo-btn'), '自分の操作の後は「1手もどす」が出る');
    $('.undo-btn').click();
    ok(UI.store.state.players[0].hand.slice().sort().join(',') === handBefore, '1手もどして手札が元に戻る');
    ok(!UI.store.state.players[0].inPlay.includes('village'), '場からも戻る');
    ok(UI.store.state.turn.actions === 1, 'アクション権も戻る');
    ok(!$('.undo-btn'), '戻したら履歴が尽きてボタンは消える');
    // 初心者モードOFFでは出さない
    byText('.hand-cards.big .card .cname', '村').closest('.card').click();
    clickText('.sheet .btn', '使う');
    ok($('.undo-btn'), '（前提）もう一度操作するとボタンが出る');
    UI.beginner = false; DOM.render();
    ok(!$('.undo-btn'), '初心者モードOFFでは「1手もどす」を出さない');
    UI.beginner = wasBeginner; DOM.render();

    // 回帰: 「1手もどす」直後の自動スキップ抑止フラグは**その対局限り**。
    //   持ち越すと、次の対局の1ターン目（手札にアクション0枚）が自動で購入フェイズへ進まなくなる。
    UI._noAutoSkipOnce = true;
    go('home');
    clickText('button', 'CPUと対戦');
    clickText('button', 'この設定で開始');
    ok(UI._noAutoSkipOnce === false, '新しい対局を始めたら自動スキップの抑止は解除される');
    timers.length = 0;
  }

  /* 【敵対レビュー回帰】種別ラベルの表記漏れ検知（ui.js は carddata.js とは**別の** TYPE_JP を持っている）。
     ここに無い種別は `typeLabel` が undefined になり「アクション・アタック・」のように末尾が欠けたラベルが出る
     （略奪者・人狼・家宝・精霊・ゾンビ・同盟の7種別で実際に出ていた）。
     **新しい種別を DOM.CARDS に足したら ui.js の TYPE_JP にも足すこと**を構造的に守らせる。 */
  {
    console.log('=== 種別ラベル：ui.js の TYPE_JP が全 type を網羅している ===');
    const D = win.DOM;
    const seen = new Set();
    Object.values(D.CARDS).forEach((c) => (c.types || []).forEach((t) => seen.add(t)));
    const bad = [];
    // カード一覧の拡大表示と同じ経路（UI._typeLabel が無いので、代表カードのラベルを組み立てて検査する）
    seen.forEach((t) => {
      const rep = Object.keys(D.CARDS).find((id) => (D.CARDS[id].types || []).indexOf(t) >= 0);
      const MAP = (win.DOM.UI && win.DOM.UI.TYPE_JP) || {};
      const lbl = D.CARDS[rep].types.map((x) => MAP[x]).join('・');
      if (!MAP[t]) bad.push(t + '(' + rep + ': ' + lbl + ')');
    });
    ok(Object.keys((win.DOM.UI && win.DOM.UI.TYPE_JP) || {}).length > 0, 'ui.js の TYPE_JP を検査できる');
    ok(bad.length === 0, 'ui.js の TYPE_JP に全カード種別がある（欠け: ' + (bad.join(', ') || 'なし') + '）');
  }

  /* 横型（DOM.LANDSCAPES）の kind ラベルの表記漏れ検知＝縦型の TYPE_JP と対になる検査。
     ここに無い kind は拡大表示で既定値の「ランドマーク / Landmark」と誤表示される
     （ally / trait / boon / hex / state が長らくそうなっていた＝2026-08-20 に修正）。
     **新しい kind を DOM.LANDSCAPES に足したら ui.js の LS_KIND_LABEL にも足すこと**を構造的に守らせる。 */
  {
    console.log('=== 横型：ui.js の LS_KIND_LABEL が全 kind を網羅している ===');
    const D = win.DOM;
    const MAP = (win.DOM.UI && win.DOM.UI.LS_KIND_LABEL) || {};
    const kinds = new Set();
    Object.values(D.LANDSCAPES || {}).forEach((ls) => { if (ls && ls.kind) kinds.add(ls.kind); });
    const missing = [...kinds].filter((k) => !MAP[k]);
    ok(Object.keys(MAP).length > 0, 'ui.js の LS_KIND_LABEL を検査できる');
    ok(kinds.size >= 10, '横型の kind を検査できている（実: ' + kinds.size + '種）');
    ok(missing.length === 0, 'ui.js の LS_KIND_LABEL に全 kind がある（欠け: ' + (missing.join(', ') || 'なし') + '）');
  }

  ok(runtimeError === null, '実行時エラーなし: ' + (runtimeError ? (runtimeError.stack || runtimeError) : ''));
} catch (e) {
  fail++;
  console.log('  ✗ 例外: ' + (e.stack || e.message));
}

console.log('\n========================================');
console.log(`UIテスト結果: ${pass} 件成功, ${fail} 件失敗`);
console.log('========================================');
process.exit(fail ? 1 : 0);
