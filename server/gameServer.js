// ============================================================
// server/gameServer.js — ドミニオン オンライン対戦サーバ（サーバ権威）
// ============================================================
//
// 役割:
//   - ルーム作成/参加（数字4桁コード）、ロビー、CPU人数/強さ設定、ホストの開始
//   - 正本ゲーム状態はサーバが保持し、共有エンジン(js/engine.js)で更新
//   - 各クライアントへ「自分視点でマスクした状態」だけ配信（他人の手札・山札は伏せる）
//   - 空席はCPUで充填し、CPUの手番はサーバ側で駆動
//   - 切断中はそのプレイヤーを一時CPU化して進行、再接続(token一致)で人間へ復帰
//
// ルール本体はクライアントと同じ js/engine.js / js/cpu.js を require して使う（二重実装しない）。

const { WebSocketServer } = require('ws');
const { randomInt, randomBytes } = require('node:crypto');

require('../js/cards.js');
require('../js/selections.js');
require('../js/engine.js');
require('../js/cpu.js');
const DOM = global.DOM;
const E = DOM.engine;
const CPU = DOM.cpu;

// 永続化（任意）。UPSTASH_REDIS_REST_URL/TOKEN が設定されていれば対戦状態を保存し、
// サーバ再起動後に復元する。未設定なら全て no-op（メモリのみ＝従来動作）。
const store = require('./persist').createStore();

const WS_PATH = '/ws';
const MAX_PLAYERS = 4;
const MIN_PLAYERS = 2;
const LEVELS = ['easy', 'normal', 'hard'];
// CPUの名前（普通の短い名前。席ごとに一定 → ロビーと対戦で同じ名前になる）
const CPU_NAMES = ['ケン', 'ユイ', 'レオ', 'ミオ', 'ソラ', 'ハル'];
function cpuName(seat) { return CPU_NAMES[seat % CPU_NAMES.length]; }

// タイミング（attachGameServer で上書き可能。テストでは短縮値を注入）
let CPU_STEP_MS = 850;        // CPUの一手ごとの間(ms)
let GRACE_MS = 60000;         // ロビー中の切断→席解放までの猶予(ms)
let STARTED_GRACE_MS = 300000; // 対戦中の切断→席を保持する猶予(ms, 5分)。この間は同じplayerIdで復帰可
let HEARTBEAT_MS = 25000;     // サーバ→クライアントの死活ping間隔(ms)
let START_ACTIVE = 'random';  // 開始プレイヤー（公式ルール: ランダム）。テストは 0 を注入して決定論化
const MAX_ROOMS = 2000;       // 同時部屋数の上限。多数接続でメモリ/コード空間(1万)を枯渇させる軽微DoSを防ぐ。

// 同期を許可する操作（サーバ側ホワイトリスト）
// 許可するアクション種別は engine が唯一の正本（DOM.engine.PLAYER_ACTIONS）。
// ここで二重管理しない＝新カードのアクションを追加し忘れてオンラインだけ壊れる事故を防ぐ。
const ALLOWED = (E && E.PLAYER_ACTIONS) ? E.PLAYER_ACTIONS : new Set();
// 使える王国カードのセット（クライアントと同じ定義を流用。セット追加時も自動で許可される）
const KINGDOM_SETS = (DOM.CARD_SETS && DOM.CARD_SETS.map((s) => s.id)) || ['basic', 'intrigue', 'random'];
/* mix モード（拡張を自由に混ぜる）＝セットIDが `mix:<王国プール>[:<横型枚数>[:<横型プール>]]` の文字列。
   CARD_SETS に無い動的IDなので、**形式と各プール名の実在を検証してから受理する**（不正な文字列で
   kingdomForSet がフォールバックし、ホストの意図しない王国で開始するのを防ぐ）。 */
function isValidKingdomSet(id) {
  if (DOM.isValidSelectionSet) return DOM.isValidSelectionSet(id);
  if (typeof id !== 'string' || id.length > 300) return false;
  if (KINGDOM_SETS.includes(id)) return true;
  if (!DOM.isMixSet || !DOM.isMixSet(id)) return false;
  if (!/^mix:[a-z0-9_]+(,[a-z0-9_]+)*(:[0-2](:[a-z0-9_-]+(,[a-z0-9_-]+)*)?)?$/.test(id)) return false;
  const m = DOM.parseMixSet(id);
  // parseMixSet は不正なプール名を捨てるので、捨てられた＝知らないプール名が混じっていた、と判定する。
  const raw = id.slice(4).split(':');
  const rawPools = (raw[0] || '').split(',').filter(Boolean);
  const rawLs = (raw[2] || '').split(',').filter(Boolean);
  if (rawPools.length !== m.pools.length || !m.pools.length) return false;
  if (rawLs.length !== m.lsPools.length) return false;
  return true;
}

const rooms = new Map();

/* ---------- 小物 ---------- */
// 送信は必ず握りつぶす。ws.send は OPEN 判定後でも throw し得る(ERR_STREAM_DESTROYED 等)、
// JSON.stringify も理論上 throw し得る。broadcast やタイマー内で呼ばれるため、ここで止めないと
// 例外が setTimeout/forEach の外へ伝播し uncaughtException → プロセス即死になる。
function send(ws, msg) {
  try {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  } catch (e) { /* 1接続の送信失敗で全体を巻き込まない */ }
}

// プロセス全体の最後の砦。各所で try/catch するが、漏れた例外でも“プロセスごと”落とさない。
// （Render では落ちると in-memory の全対戦が消えて復帰不能になるため、稼働継続を優先）
let _guardsInstalled = false;
function installProcessGuards() {
  if (_guardsInstalled) return;
  _guardsInstalled = true;
  if (typeof process !== 'undefined' && process.on) {
    process.on('uncaughtException', (err) => { try { console.error('[dominion] uncaughtException:', (err && (err.stack || err.message)) || err); } catch (e) { /* noop */ } });
    process.on('unhandledRejection', (reason) => { try { console.error('[dominion] unhandledRejection:', (reason && (reason.stack || reason.message)) || reason); } catch (e) { /* noop */ } });
  }
}
function genToken() { return randomBytes(24).toString('base64url'); }
function genCode() {
  for (let attempt = 0; attempt < 300; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += String(randomInt(10));
    if (!rooms.has(code)) return code;
  }
  throw new Error('ルームコードの空きがありません');
}
function sanitizeName(raw) { return String(raw == null ? '' : raw).trim().slice(0, 16); }

/* ---------- 座席・CPU ---------- */
function usedSeats(room) { return new Set(room.members.map((m) => m.seat)); }
function nextFreeSeat(room) {
  const used = usedSeats(room);
  for (let i = 0; i < MAX_PLAYERS; i++) if (!used.has(i)) return i;
  return -1;
}
function cpuSeats(room) {
  const used = usedSeats(room);
  const free = [];
  for (let i = 0; i < MAX_PLAYERS; i++) if (!used.has(i)) free.push(i);
  return free.slice(0, room.cpuCount);
}
function clampCpu(room) {
  const maxCpu = Math.max(0, MAX_PLAYERS - room.members.length);
  room.cpuCount = Math.min(Math.max(0, room.cpuCount), maxCpu);
}
function connectedHumans(room) { return room.members.filter((m) => m.connected).length; }

/* ---------- ロビー ---------- */
function lobbyPlayers(room) {
  const humans = [...room.members]
    .sort((a, b) => a.seat - b.seat)
    .map((m) => ({ seat: m.seat, name: m.name, isHost: m.isHost, connected: m.connected, isCpu: false }));
  const cpus = cpuSeats(room).map((seat) => ({ seat, name: cpuName(seat), isHost: false, connected: true, isCpu: true, level: room.cpuLevel }));
  return [...humans, ...cpus].sort((a, b) => a.seat - b.seat);
}
function broadcastLobby(room) {
  clampCpu(room);
  const humans = connectedHumans(room);
  const total = room.members.length + room.cpuCount;
  const msg = {
    t: 'lobby',
    code: room.code,
    players: lobbyPlayers(room),
    canStart: humans >= 1 && total >= MIN_PLAYERS && total <= MAX_PLAYERS &&
      !DOM.selectionProblem(room.kingdomSet || 'basic', room.kingdomRequirements, room.kingdomExcluded, room.kingdomOptions),
    cpuCount: room.cpuCount,
    maxCpu: Math.max(0, MAX_PLAYERS - room.members.length),
    cpuLevel: room.cpuLevel,
    kingdomSet: room.kingdomSet || 'basic',
    kingdomRequirements: DOM.normalizeKingdomRequirements(room.kingdomRequirements),
    kingdomExcluded: room.kingdomExcluded || [],
    kingdomOptions: DOM.normalizeMixOptions(room.kingdomOptions),
    randomOrder: room.randomOrder !== false,
  };
  for (const m of room.members) send(m.ws, msg);
  persistRoom(room);
}

/* ---------- 配信（視点別マスク） ---------- */
function broadcastState(room) {
  if (!room.state) return;
  for (const m of room.members) {
    if (!m.connected) continue;
    // canUndo＝この席が今「1手もどす」を頼めるか。undoFree＝相手の同意なしで戻せるか（買い物だけ）。
    //   どちらもクライアントのボタン表示用で、判定の正本はサーバ（受理時に必ず再判定する）。
    const can = canUndoSeat(room, m.seat);
    send(m.ws, { t: 'state', state: E.maskStateFor(room.state, m.seat), canUndo: can, undoFree: can && isNoConsentUndoableBuy(room, m.seat) });
  }
  persistRoom(room);
}

/* ---------- 1手もどす（オンライン＝他の人間プレイヤー全員の承認制） ----------
   ローカルと違い state はサーバが正本なので、サーバが「人間が自分で行った操作の直前の状態」を
   積んでおき、要求 → 他の接続中の人間 全員が許可 → 巻き戻す。
   - 積むのは人間の action のみ（CPUの手番は積まない）＝1回もどすと「間に挟まったCPUの手番」ごと戻る。
   - 頼めるのは「今その席が操作できる場面」かつ「履歴の一番上が自分の手」のときだけ。
   - 履歴は**永続化しない**（Upstashが肥大するため）。サーバ再起動後の復元直後は空＝1手指すまで使えない。 */
/* UNDO_MAX＝1部屋が持つ巻き戻し地点の数。state は reduce のたびに deep clone される独立オブジェクトなので、
   ここに積んだぶんだけ実ヒープを持つ（1局面おおよそ 10〜25KB）。MAX_ROOMS=2000 の想定メモリを膨らませない
   ため小さめにする（「1手もどす」用途には十分）。 */
const UNDO_MAX = 12;
let UNDO_VOTE_MS = 45000;    // 承認待ちのタイムアウト(ms)

// prevState＝reduce に渡す**前**の state（＝戻り先）。呼び出し側が「実際に局面が変わったとき」だけ積む。
function pushUndoPoint(room, seat, prevState, action) {
  if (!room.history) room.history = [];
  room.history.push({ state: prevState, seat, action });
  if (room.history.length > UNDO_MAX) room.history.shift();
}

/* 「買い物（カードの購入）だけは相手の同意なしで戻せる」判定。
   購入が安全なのは3つの性質による：
   ① **乱数を消費しない**＝獲得した札は捨て札に置くだけ。ドローもシャッフルも起きないので、
      戻して買い直しても山札は変わらない（シャッフルは片付け＝END_TURN の中で起きる）。
   ② **情報が増えない**＝サプライは公開情報、自分のコインも自分の情報。金貨→銀貨に買い換えても何も分からない。
   ③ **購入では終局しない**＝`gameOver` が立つのは cleanupAndAdvance の中だけ。最後の属州を買っても
      その場で結果画面（＝`result.deckCards` による全員のデッキ公開）は出ないので、覗いて戻すことができない。
   ただし購入でも例外がある（愚者の黄金＝相手に選択を投げる／幽霊城・不正利得＝相手の札が動く／
   宿屋＝自分の捨て札をシャッフルする）。**カード名を列挙すると新カードで漏れる**ので、
   「相手に一切触っていない・自分の山札も手札も動いていない」ことを**その場で証明**する方式にする。
   証明できないものは従来どおり承認制へ落ちる（拒否ではない）。 */
function isNoConsentUndoableBuy(room, seat) {
  const h = room.history && room.history[room.history.length - 1];
  if (!h || h.seat !== seat) return false;
  if (!h.action || h.action.type !== 'BUY') return false; // カードの購入のみ（イベント/プロジェクトは対象外）
  const cur = room.state, prev = h.state;
  if (!cur || !prev || !cur.turn || !prev.turn) return false;
  if (cur.gameOver || prev.gameOver) return false;
  if (cur.pending || prev.pending) return false;          // 誰かに何かを聞いている最中は不可
  if ((cur.onGainQueue || []).length || (cur.onTrashQueue || []).length) return false;
  // 同じターン・同じフェイズの中に留まっていること（END_TURN をまたぐと片付けで引き直しになる／
  // ヴィラのように購入フェイズから戻る札も対象外にする）
  if (cur.turn.active !== prev.turn.active || cur.turn.phase !== prev.turn.phase) return false;
  if (!Array.isArray(cur.players) || cur.players.length !== prev.players.length) return false;
  /* 夜想曲：祝福/呪詛/状態は「カード」ではないので山札・手札の比較では捕まらない。
     呪われた村を買うと**自分が呪詛を受ける**（生活苦 -2VP／錯乱／嫉妬／祝福デッキの消費）ので、
     これらが1ビットでも動いていたら同意なしの巻き戻しは認めない（見てから無料でやり直せてしまう）。 */
  if (JSON.stringify(cur.boons || null) !== JSON.stringify(prev.boons || null)) return false;
  if (JSON.stringify(cur.hexes || null) !== JSON.stringify(prev.hexes || null)) return false;
  if ((cur.lostInTheWoods == null ? -1 : cur.lostInTheWoods) !== (prev.lostInTheWoods == null ? -1 : prev.lostInTheWoods)) return false;
  /* 【実バグ修正】暗黒時代：廃墟/騎士の山は maskStateFor が**一番上の1枚だけ**公開している。
     買うと次の1枚が配信される＝「見てから無料で戻す」ができてしまうので、伏せ札の山が動いていたら
     同意なしにはしない（従来どおり承認制へ落とす）。
     ※城と同盟の分割山6組は**全公開**なので比較しない（比較すると買うたびに承認制になり UX だけ落ちる）。
     ※`splitRotated`（同盟の循環で2段分割山の上下が入れ替わる）も「購入で動きうる非プレイヤー状態」として比較する。 */
  for (const k of (E.HIDDEN_MIXED_PILE_KEYS || ['ruins', 'knights'])) {
    if (JSON.stringify(cur[k] || null) !== JSON.stringify(prev[k] || null)) return false;
  }
  if (JSON.stringify(cur.splitRotated || null) !== JSON.stringify(prev.splitRotated || null)) return false;
  /* 略奪：戦利品(Loot)の山は**中身も順序も完全に伏せられている**。戦利品を獲得すると山の一番上が変わり、
     獲得した1枚が全員に公開される＝**情報が増える**ので、同意なしの巻き戻しは認めない
     （伏せ札の騎士の山と同型の覗き見穴になる）。 */
  if ((cur.loot || []).length !== (prev.loot || []).length) return false;
  if (JSON.stringify(cur.loot || null) !== JSON.stringify(prev.loot || null)) return false;
  const NOCTURNE_STATE = ['deluded', 'envious', 'misery', 'boonsInFront', 'boonsHeld', 'riverDraws', 'guardianActive', 'houndsAside'];
  for (let i = 0; i < cur.players.length; i++) {
    if (i === seat) {
      // 自分：山札と手札が1枚も動いていないこと（動いていたらシャッフル or 山札上への配置＝乱数/情報が絡む）
      if (JSON.stringify(cur.players[i].deck) !== JSON.stringify(prev.players[i].deck)) return false;
      if (JSON.stringify(cur.players[i].hand) !== JSON.stringify(prev.players[i].hand)) return false;
      for (const k of NOCTURNE_STATE) {
        if (JSON.stringify(cur.players[i][k] || null) !== JSON.stringify(prev.players[i][k] || null)) return false;
      }
    } else if (JSON.stringify(cur.players[i]) !== JSON.stringify(prev.players[i])) {
      return false; // 相手に一切影響していないこと（呪いの配布・手札を山札の上へ 等はここで弾かれる）
    }
  }
  return true;
}
function undoTopSeat(room) {
  const h = room.history && room.history[room.history.length - 1];
  return h ? h.seat : null;
}
function canUndoSeat(room, seat) {
  if (!room || !room.started || !room.state || room.state.gameOver) return false;
  if (E.actor(room.state) !== seat) return false; // 自分が操作できる場面だけ
  return undoTopSeat(room) === seat;
}
// 承認が要る相手＝「席がまだ人間のもの」（expired＝猶予切れでCPUに引き継がれた席は対象外）。
//   **接続中かどうかで判定してはいけない**：対戦中の切断者は startedGrace(本番5分)の間 席を人間のまま保持され、
//   engine 上も現役（サーバは彼を待って進行を止める）。そこを外すと「相手がバックグラウンド落ちしている隙に
//   承認ゼロで何手でも巻き戻せる」＝承認制のバイパスになる（敵対レビューで実証）。
function otherHumanSeats(room, seat) {
  return room.members.filter((m) => !m.expired && m.seat !== seat);
}
function clearUndoReq(room) {
  if (room && room.undoReq && room.undoReq.timer) clearTimeout(room.undoReq.timer);
  if (room) room.undoReq = null;
}
function sendAll(room, msg) {
  for (const m of room.members) if (m.connected) send(m.ws, msg);
}
// 承認が揃った（or 他に人間がいない）→ 実際に巻き戻す
function applyUndo(room, seat) {
  if (!canUndoSeat(room, seat)) return false;
  if (room.cpuTimer) { clearTimeout(room.cpuTimer); room.cpuTimer = null; } // 古い局面向けのCPU予約を捨てる
  room.state = room.history.pop().state;
  // 巻き戻すと当該操作の log 行ごと消えるので、**巻き戻した事実を state.log に残す**。
  //   log は state に載る＝切断していた人も resume 時に必ず受け取れる（後から確認できる）。
  const who = room.state.players[seat];
  if (Array.isArray(room.state.log)) {
    // engine の log() と同じ形（logSeq を進める＝クライアントの効果音/差分検出が正しく動く／200行で刈る）
    room.state.log.push(`${(who && who.name) || 'プレイヤー'} は1手もどした。`);
    room.state.logSeq = (room.state.logSeq || 0) + 1;
    if (room.state.log.length > 200) room.state.log = room.state.log.slice(-200);
  }
  // 巻き戻した state は「その時点の接続状況」を持っている。切断/復帰/CPU代行まで巻き戻さないよう、
  // 今の接続状況で上書きし直す（人間席のみ。純粋なCPU席はスナップショットでもCPUのまま）。
  for (const m of room.members) {
    if (m.expired) { setSeatCpu(room, m.seat, true); setSeatDc(room, m.seat, false); }
    else { setSeatCpu(room, m.seat, false); setSeatDc(room, m.seat, !m.connected); }
  }
  broadcastState(room);
  scheduleCpuTick(room, room.cpuStepMs);
  return true;
}

/* ---------- 永続化（再起動後の復元用） ---------- */
// 永続化する部屋スナップショット。ws/タイマーなど直列化できないものは除外。
function roomSnapshot(room) {
  return {
    code: room.code,
    started: !!room.started,
    state: room.state || null,
    cpuCount: room.cpuCount,
    cpuLevel: room.cpuLevel,
    kingdomSet: room.kingdomSet || 'basic',
    kingdomRequirements: DOM.normalizeKingdomRequirements(room.kingdomRequirements),
    kingdomExcluded: room.kingdomExcluded || [],
    kingdomOptions: DOM.normalizeMixOptions(room.kingdomOptions),
    randomOrder: room.randomOrder !== false,
    members: room.members.map((m) => ({ seat: m.seat, name: m.name, isHost: m.isHost, token: m.token })),
  };
}
// 連続する状態変化を 1.2 秒に1回へ間引いて保存（Upstashのリクエスト数を抑える）。
function persistRoom(room) {
  if (!store.enabled || !room || room._destroyed) return;
  if (room._persistTimer) return;
  room._persistTimer = setTimeout(() => {
    room._persistTimer = null;
    if (!room._destroyed) store.save(room.code, roomSnapshot(room));
  }, 1200);
}
// 起動時にスナップショットから部屋を復元。全員切断状態で作り、resume(token一致)で各人が戻る。
function restoreRoom(snap) {
  if (!snap || !snap.code || rooms.has(snap.code)) return;
  if (snap.state && snap.state.gameOver) { store.del(snap.code); return; } // 終了済みは復元しない
  const room = {
    code: snap.code, members: [], started: !!snap.started, state: snap.state || null,
    cpuCount: snap.cpuCount != null ? snap.cpuCount : 1, cpuLevel: snap.cpuLevel || 'normal',
    kingdomSet: snap.kingdomSet || 'basic', randomOrder: snap.randomOrder !== false, cpuTimer: null,
    kingdomRequirements: DOM.normalizeKingdomRequirements(snap.kingdomRequirements),
    kingdomExcluded: Array.isArray(snap.kingdomExcluded) ? snap.kingdomExcluded.filter((c) => DOM.PRESET_CARD_IDS.includes(c)) : [],
    kingdomOptions: DOM.normalizeMixOptions(snap.kingdomOptions),
    history: [], undoReq: null, // 巻き戻し履歴は永続化しない（復元直後は1手もどせない）
    graceMs: GRACE_MS, startedGraceMs: STARTED_GRACE_MS, cpuStepMs: CPU_STEP_MS,
  };
  room.members = (snap.members || []).map((m) => ({
    ws: null, seat: m.seat, name: m.name, isHost: m.isHost, connected: false, token: m.token, graceTimer: null, expired: false,
  }));
  if (room.started && room.state) room.members.forEach((m) => setSeatDc(room, m.seat, true));
  rooms.set(room.code, room);
  // 復元直後は誰も接続していない。猶予の間に resume が来なければ掃除する。
  room.members.forEach((m) => scheduleRelease(room, m, false)); // 復元直後は即破棄せず猶予で resume を待つ
  return room;
}

/* ---------- 開始 ---------- */
function buildConfigs(room) {
  clampCpu(room);
  const total = room.members.length + room.cpuCount;
  const bySeat = {};
  for (const m of room.members) bySeat[m.seat] = { name: m.name, isCpu: false, level: 'normal' };
  const cseats = cpuSeats(room);
  cseats.forEach((seat) => { bySeat[seat] = { name: cpuName(seat), isCpu: true, level: room.cpuLevel }; });
  // 座席 0..total-1 を詰めて並べる（members は最小空席から割当・CPUも最小空席を埋めるので連続）
  const seats = Object.keys(bySeat).map(Number).sort((a, b) => a - b);
  // members の seat を 0..total-1 の連番へ正規化（途中退室で歯抜けがあっても詰める）
  const remap = {};
  seats.forEach((s, idx) => { remap[s] = idx; });
  room.members.forEach((m) => { m.seat = remap[m.seat]; });
  return seats.map((s) => bySeat[s]);
}
function startGame(room) {
  const configs = buildConfigs(room);
  if (configs.length < MIN_PLAYERS) return;
  // 王国カード（基本/陰謀/ランダム/mix）。ランダム系はサーバ権威で1度だけ確定し全員で共有する。
  const problem = DOM.selectionProblem(room.kingdomSet || 'basic', room.kingdomRequirements, room.kingdomExcluded, room.kingdomOptions);
  if (problem) {
    room.members.forEach((m) => send(m.ws, { t: 'error', message: problem }));
    return;
  }
  const kingdom = DOM.kingdomForSet ? DOM.kingdomForSet(room.kingdomSet || 'basic', room.kingdomRequirements, room.kingdomExcluded, room.kingdomOptions) : null;
  // 横型ランドスケープ（ランドマーク/イベント/プロジェクト）もサーバ権威で1度だけ確定して全員で共有する。
  //   **landscapesForSet が唯一の入口**（3種を別々に引くと mix で「合計最大2枚」を超える）。
  const ls = DOM.landscapesForSet ? DOM.landscapesForSet(room.kingdomSet || 'basic') : { landmarks: [], events: [], projects: [], ways: [] };
  const landmarks = ls.landmarks, events = ls.events, projects = ls.projects, ways = ls.ways || [], traits = ls.traits || [];
  // 手番順: テストは START_ACTIVE に整数(0)を注入して決定論化するので最優先。
  // 本番はホストのトグル（randomOrder）に従う：ランダム＝開始席をランダム化／上から順＝席0(ホスト)固定。
  const startActive = Number.isInteger(START_ACTIVE)
    ? START_ACTIVE
    : (room.randomOrder !== false ? 'random' : 0);
  room.state = E.createInitialState(configs, kingdom, { startActive, landmarks, events, projects, ways, traits });
  room.started = true;
  room.history = [];      // 「1手もどす」の履歴は対局ごと（再戦で前の対局へ戻れないように捨てる）
  clearUndoReq(room);
  for (const m of room.members) {
    send(m.ws, { t: 'started', you: m.seat, state: E.maskStateFor(room.state, m.seat), canUndo: false });
  }
  persistRoom(room);
  scheduleCpuTick(room, room.cpuStepMs);
}

/* ---------- サーバ側 CPU 駆動 ---------- */
function currentIsCpu(room) {
  if (!room.state || room.state.gameOver) return false;
  const actor = E.actor(room.state);
  return !!room.state.players[actor].isCpu;
}
function scheduleCpuTick(room, delay) {
  if (room.cpuTimer) { clearTimeout(room.cpuTimer); room.cpuTimer = null; }
  if (!room.started || !currentIsCpu(room)) return;
  if (connectedHumans(room) === 0) return; // 観戦者ゼロなら一時停止（再接続で再開）
  room.cpuTimer = setTimeout(() => {
    room.cpuTimer = null;
    // タイマー内の例外は uncaughtException → プロセス死になるため、全体を保護する。
    try {
      if (!room.started || !currentIsCpu(room) || room._destroyed) return;
      const action = CPU.decide(room.state);
      room.state = E.reduce(room.state, action);
      broadcastState(room);
      scheduleCpuTick(room, CPU.delayFor(action));
    } catch (e) {
      try { console.error('[dominion] CPU tick error:', (e && e.message) || e); } catch (e2) { /* noop */ }
    }
  }, delay);
}

/* ---------- 切断・復帰の席状態 ---------- */
function setSeatCpu(room, seat, isCpu) {
  if (!room.state) return;
  const p = room.state.players[seat];
  if (!p) return;
  if (isCpu) { p.isCpu = true; p.cpuLevel = room.cpuLevel; }
  else { p.isCpu = false; }
}
// 席を「切断中(再接続待ち)」としてマーク。dc=true の人間席は CPU が代行しない（手札を保持して待つ）。
function setSeatDc(room, seat, dc) {
  if (!room.state) return;
  const p = room.state.players[seat];
  if (p) p.dc = !!dc;
}
function scheduleRelease(room, member, allowImmediate) {
  if (member.graceTimer) clearTimeout(member.graceTimer);
  // 未開始ロビーで、この切断により無人になる部屋（＝作成者のみで誰も join していない等）は
  // 猶予を待たず即破棄する。create→即切断でルームコード空間を占有する軽微DoSを防ぐ。
  // 対戦中(started)や、他に接続中の人間が残るロビーは従来どおり猶予を張って復帰を待つ。
  // ただし復元直後(restoreRoom)は全員が未接続で始まるため即破棄しない（resume 猶予を残す）＝allowImmediate:false。
  if (allowImmediate !== false && !room.started && room.members.filter((m) => m !== member && m.connected).length === 0) {
    destroyRoom(room); return;
  }
  const grace = room.started ? room.startedGraceMs : room.graceMs;
  member.graceTimer = setTimeout(() => {
    member.graceTimer = null;
    // 猶予タイマー内の例外も uncaughtException → プロセス死になるため保護する。
    try {
      if (member.connected || room._destroyed) return; // 既に復帰済み/破棄済み
      if (room.started) {
        // 猶予切れ：この席はもう戻らない扱い。CPUに引き継いで残りのプレイヤーが続行できるようにする。
        member.expired = true;
        setSeatDc(room, member.seat, false);
        setSeatCpu(room, member.seat, true);
        broadcastState(room);
        scheduleCpuTick(room, room.cpuStepMs);
        // 接続中の人間が誰もおらず、全メンバーの猶予が切れていれば部屋を破棄。
        if (connectedHumans(room) === 0 && room.members.every((m) => m.expired)) destroyRoom(room);
        return;
      }
      // ロビー中は席を解放
      room.members = room.members.filter((m) => m !== member);
      if (member.isHost && room.members.length && !room.members.some((m) => m.isHost)) room.members[0].isHost = true;
      if (room.members.length === 0) { destroyRoom(room); return; }
      broadcastLobby(room);
    } catch (e) {
      try { console.error('[dominion] grace timer error:', (e && e.message) || e); } catch (e2) { /* noop */ }
    }
  }, grace);
}
function destroyRoom(room) {
  if (room._destroyed) return;          // 冪等化：二重破棄でも無害
  room._destroyed = true;
  if (room.cpuTimer) { clearTimeout(room.cpuTimer); room.cpuTimer = null; }
  if (room._persistTimer) { clearTimeout(room._persistTimer); room._persistTimer = null; }
  clearUndoReq(room); // 承認待ちタイマーを残さない
  store.del(room.code); // 永続化済みなら削除（ゴミを残さない）
  for (const m of room.members) {
    if (m.graceTimer) { clearTimeout(m.graceTimer); m.graceTimer = null; }
    // 破棄時点でメンバーは切断済み(ws=null)が前提。万一残っていれば閉じるだけ（リスナーは
    // 触らない＝ws内部のclients掃除/errorハンドラを巻き添えにしない）。
    if (m.ws) { try { m.ws.close(); } catch (e) { /* noop */ } m.ws = null; }
  }
  rooms.delete(room.code);
}

/* ============================================================
   接続ハンドラ
   ============================================================ */
function handleConnection(ws) {
  let room = null;
  let me = null;
  let badJoins = 0;

  // ★最重要: 各WebSocketに 'error' リスナーを必ず付ける。
  // ws(EventEmitter)は 'error' をリスナー無しで emit すると throw → プロセス即死。
  // 本番では ECONNRESET / NATタイムアウト等で頻繁に 'error' が飛ぶため、ここで握らないと落ちる。
  ws.on('error', (err) => { try { console.error('[dominion] ws error:', (err && err.code) || (err && err.message) || err); } catch (e) { /* noop */ } });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    // メッセージ処理全体を保護。switch内のどこで throw しても、emitの外へ出さない（=プロセス死を防ぐ）。
    try {
      // キープアライブ：クライアントのpingに即pongを返す（NAT/Renderのアイドル切断防止＆死活確認）
      if (msg.t === 'ping') { ws.isAlive = true; send(ws, { t: 'pong' }); return; }
      if (msg.t === 'pong') { ws.isAlive = true; return; }

      switch (msg.t) {
      case 'create': {
        if (room) return;
        if (rooms.size >= MAX_ROOMS) { send(ws, { t: 'error', message: '混雑しています。しばらくしてから再試行してください' }); return; }
        let code;
        try { code = genCode(); } catch { send(ws, { t: 'error', message: 'ルームを作成できませんでした' }); return; }
        room = {
          code, members: [], started: false, state: null,
          cpuCount: 1, cpuLevel: 'normal', kingdomSet: 'basic', randomOrder: true, cpuTimer: null,
          kingdomRequirements: DOM.normalizeKingdomRequirements(),
          kingdomExcluded: [],
          kingdomOptions: DOM.normalizeMixOptions({ mode: 'balanced' }),
          history: [], undoReq: null, // 1手もどす（永続化しない＝再起動後は空）
          graceMs: GRACE_MS, startedGraceMs: STARTED_GRACE_MS, cpuStepMs: CPU_STEP_MS,
        };
        rooms.set(code, room);
        me = { ws, seat: 0, name: sanitizeName(msg.name) || 'ホスト', isHost: true, connected: true, token: genToken(), graceTimer: null, expired: false };
        room.members.push(me);
        send(ws, { t: 'joined', code, you: me.seat, isHost: true, token: me.token, started: false });
        broadcastLobby(room);
        break;
      }
      case 'join': {
        if (room) return;
        const target = rooms.get(String(msg.code || '').trim());
        if (!target) {
          if (++badJoins >= 12) { send(ws, { t: 'error', message: '試行が多すぎます。入り直してください', fatal: true }); try { ws.close(); } catch (e) { /* noop */ } return; }
          send(ws, { t: 'error', message: 'ルームが見つかりません' }); return;
        }
        badJoins = 0;
        if (target.started) { send(ws, { t: 'error', message: 'このルームは開始済みです' }); return; }
        const seat = nextFreeSeat(target);
        if (seat < 0) { send(ws, { t: 'error', message: 'ルームが満員です（最大4人）' }); return; }
        room = target;
        me = { ws, seat, name: sanitizeName(msg.name) || ('プレイヤー' + (seat + 1)), isHost: false, connected: true, token: genToken(), graceTimer: null, expired: false };
        room.members.push(me);
        send(ws, { t: 'joined', code: room.code, you: me.seat, isHost: false, token: me.token, started: false });
        broadcastLobby(room);
        break;
      }
      case 'resume': {
        if (room) return;
        const target = rooms.get(String(msg.code || '').trim());
        // 部屋がもう無い（サーバ再起動など）→ 復帰不能を明示（ROOM_GONE）
        if (!target) { send(ws, { t: 'error', message: 'この対戦はもう存在しません', fatal: true, reason: 'ROOM_GONE' }); return; }
        const member = target.members.find((m) => m.seat === msg.you && m.token === msg.token);
        if (!member) { send(ws, { t: 'error', message: 'この対戦に復帰できませんでした', fatal: true, reason: 'ROOM_GONE' }); return; }
        // 旧接続を片付ける。先に member.ws を外して旧wsのcloseハンドラを無効化する
        // （close側の me.ws!==ws チェックで早期returnする）。旧wsは close すれば ws ライブラリが
        // 内部リスナーで wss.clients から除去し、参照が切れて GC される（リスナーは手動除去しない
        // ＝ライブラリ内部のclients掃除リスナーを巻き添えにしないため）。
        if (member.ws && member.ws !== ws) {
          const oldWs = member.ws;
          member.ws = null;
          try { oldWs.close(); } catch (e) { /* noop */ }
        }
        if (member.graceTimer) { clearTimeout(member.graceTimer); member.graceTimer = null; }
        member.ws = ws; member.connected = true; member.expired = false;
        room = target; me = member;
        send(ws, { t: 'joined', code: target.code, you: member.seat, isHost: member.isHost, token: member.token, started: target.started });
        if (target.started && target.state) {
          setSeatDc(target, member.seat, false);   // 切断中マーク解除
          setSeatCpu(target, member.seat, false);  // CPU代行していたら人間へ戻す
          send(ws, { t: 'started', you: member.seat, state: E.maskStateFor(target.state, member.seat), canUndo: canUndoSeat(target, member.seat) });
          broadcastState(target);                  // 他メンバーへも「復帰」を反映（再接続中…表示が消える）
          scheduleCpuTick(target, target.cpuStepMs);
        } else {
          broadcastLobby(target);
        }
        break;
      }
      case 'rename': {
        if (!room || !me || room.started) return;
        me.name = sanitizeName(msg.name) || me.name;
        broadcastLobby(room);
        break;
      }
      case 'setCpu': {
        if (!room || !me || !me.isHost || room.started) return;
        room.cpuCount = Number.isFinite(msg.count) ? Math.floor(msg.count) : room.cpuCount;
        broadcastLobby(room);
        break;
      }
      case 'setConfig': {
        if (!room || !me || !me.isHost || room.started) return;
        if (LEVELS.includes(msg.cpuLevel)) room.cpuLevel = msg.cpuLevel;
        if (isValidKingdomSet(msg.kingdomSet)) room.kingdomSet = msg.kingdomSet;
        if (typeof msg.randomOrder === 'boolean') room.randomOrder = msg.randomOrder;
        if (msg.kingdomOptions && typeof msg.kingdomOptions === 'object' && !Array.isArray(msg.kingdomOptions)) {
          room.kingdomOptions = DOM.normalizeMixOptions(msg.kingdomOptions);
        }
        if (Array.isArray(msg.kingdomExcluded) && msg.kingdomExcluded.length <= 700 && msg.kingdomExcluded.every((c) => DOM.PRESET_CARD_IDS.includes(c))) {
          room.kingdomExcluded = [...new Set(msg.kingdomExcluded)];
        }
        if (msg.kingdomRequirements && typeof msg.kingdomRequirements === 'object' && !Array.isArray(msg.kingdomRequirements)) {
          room.kingdomRequirements = DOM.normalizeKingdomRequirements(room.kingdomRequirements);
          DOM.KINGDOM_REQUIREMENTS.forEach((r) => {
            if (typeof msg.kingdomRequirements[r.key] === 'boolean') room.kingdomRequirements[r.key] = msg.kingdomRequirements[r.key];
          });
        }
        broadcastLobby(room);
        break;
      }
      case 'start': {
        if (!room || !me || !me.isHost || room.started) return;
        clampCpu(room);
        const total = room.members.length + room.cpuCount;
        if (connectedHumans(room) < 1 || total < MIN_PLAYERS || total > MAX_PLAYERS) {
          send(ws, { t: 'error', message: '人間1人以上・合計2〜4人で開始できます' }); return;
        }
        startGame(room);
        break;
      }
      case 'rematch': {
        // 終局後、同じ部屋・同じメンバーで再戦（ホストのみ）。部屋コードの共有し直しが不要になる。
        if (!room || !me || !me.isHost || !room.started || !room.state || !room.state.gameOver) return;
        // 切断中（結果画面から退出済み等）のメンバーは外し、席は buildConfigs が詰め直す
        for (const m of room.members.slice()) {
          if (!m.connected) {
            if (m.graceTimer) { clearTimeout(m.graceTimer); m.graceTimer = null; }
            room.members.splice(room.members.indexOf(m), 1);
          }
        }
        clampCpu(room);
        // 相手が抜けて1人になっていたら CPU を補充して対戦を成立させる
        if (room.members.length + room.cpuCount < MIN_PLAYERS) {
          room.cpuCount = Math.min(MAX_PLAYERS - room.members.length, MIN_PLAYERS - room.members.length);
        }
        startGame(room);
        break;
      }
      case 'action': {
        if (!room || !me || !room.started || !room.state) return;
        if (room.state.gameOver) { send(ws, { t: 'error', message: 'この対戦は終了しました' }); return; }
        const action = msg.action;
        if (!action || typeof action !== 'object' || !ALLOWED.has(action.type)) { send(ws, { t: 'error', message: 'この操作は対応していません' }); return; }
        if (E.actor(room.state) !== me.seat) { send(ws, { t: 'error', message: 'あなたの操作できる場面ではありません' }); return; }
        // 局面が動いたら「確認中の取り消し」は無効にする（承認が古い局面に当たらないように）
        if (room.undoReq) { clearUndoReq(room); sendAll(room, { t: 'undoDenied', reason: 'stale' }); }
        const prevState = room.state;
        let nextState;
        try { nextState = E.reduce(room.state, action); }
        catch { send(ws, { t: 'error', message: '無効な操作です' }); return; }
        // engine は「無効な操作」を **state を変えずに** 返す（throw しない）。それを巻き戻し地点に積むと
        //   「押しても何も戻らない undo」が積み上がり、相手の承認を無駄に消費し、履歴メモリも食う。
        //   → **局面が実際に変わったときだけ**積む（reduce は毎回 clone を返すので参照比較は使えない）。
        if (JSON.stringify(nextState) !== JSON.stringify(prevState)) pushUndoPoint(room, me.seat, prevState, action);
        room.state = nextState;
        broadcastState(room);
        scheduleCpuTick(room, room.cpuStepMs);
        break;
      }
      case 'undo': {
        // 「1手もどす」の要求。他に接続中の人間がいなければ即実行、いれば全員の承認を待つ。
        if (!room || !me || !room.started || !room.state) return;
        if (room.state.gameOver) { send(ws, { t: 'error', message: 'この対戦は終了しました' }); return; }
        if (room.undoReq) { send(ws, { t: 'error', message: '取り消しの確認中です' }); return; }
        if (!canUndoSeat(room, me.seat)) { send(ws, { t: 'error', message: 'いまは1手もどせません' }); return; }
        const others = otherHumanSeats(room, me.seat);
        // 「買い物だけ」＝相手にも乱数にも一切触っていないと証明できる購入は、同意なしで即戻す
        //   （相手が切断中でも構わない＝その相手の状態は1ビットも変わらないため）。
        const free = isNoConsentUndoableBuy(room, me.seat);
        if (free || others.length === 0) {
          if (applyUndo(room, me.seat)) sendAll(room, { t: 'undoDone', by: me.seat, name: me.name, free });
          else send(ws, { t: 'error', message: 'いまは1手もどせません' });
          return;
        }
        // 席が人間のまま残っている相手が切断中なら、承認を取りようがないので**受理しない**。
        //   （猶予が切れて CPU に引き継がれれば expired=true になり、自動的に承認不要へ落ちる）
        if (others.some((m) => !m.connected)) { send(ws, { t: 'error', message: '相手の再接続を待っています' }); return; }
        const req = { seat: me.seat, need: others.map((m) => m.seat), yes: [], timer: null };
        req.timer = setTimeout(() => {
          try {
            if (room._destroyed || room.undoReq !== req) return;
            clearUndoReq(room);
            sendAll(room, { t: 'undoDenied', reason: 'timeout' });
          } catch (e) { try { console.error('[dominion] undo timeout error:', (e && e.message) || e); } catch (e2) { /* noop */ } }
        }, UNDO_VOTE_MS);
        room.undoReq = req;
        for (const m of room.members) {
          if (!m.connected) continue;
          if (m.seat === me.seat) send(m.ws, { t: 'undoPending' });
          else send(m.ws, { t: 'undoAsk', from: me.seat, name: me.name });
        }
        break;
      }
      case 'undoVote': {
        if (!room || !me || !room.undoReq) return;
        const req = room.undoReq;
        if (req.need.indexOf(me.seat) < 0) return; // 頼まれていない席の投票は無視
        if (!msg.ok) { clearUndoReq(room); sendAll(room, { t: 'undoDenied', reason: 'rejected', name: me.name }); return; }
        if (req.yes.indexOf(me.seat) < 0) req.yes.push(me.seat);
        if (req.yes.length < req.need.length) return; // まだ全員そろっていない
        const seat = req.seat;
        const asker = room.members.find((m) => m.seat === seat);
        clearUndoReq(room);
        if (applyUndo(room, seat)) sendAll(room, { t: 'undoDone', by: seat, name: asker ? asker.name : '' });
        else sendAll(room, { t: 'undoDenied', reason: 'stale' });
        break;
      }
      }
    } catch (e) {
      try { console.error('[dominion] message handler error:', (e && e.message) || e); } catch (e2) { /* noop */ }
    }
  });

  ws.on('close', () => {
    if (!room || !me) return;
    if (me.ws !== ws) return; // 既に別接続へ置き換わっている
    me.connected = false; me.ws = null;
    // 「1手もどす」の確認中に当事者が落ちたら成立しないので破棄する（誰も待たされない）
    if (room.undoReq && (room.undoReq.seat === me.seat || room.undoReq.need.indexOf(me.seat) >= 0)) {
      clearUndoReq(room);
      sendAll(room, { t: 'undoDenied', reason: 'stale' });
    }
    if (!room.started) {
      broadcastLobby(room);
      scheduleRelease(room, me);
    } else {
      // 対戦中：席を「切断中(再接続待ち)」にする。猶予の間はCPU代行せず手札を保持して待つ。
      // 相手には dc=true が配信され「再接続中…」が表示される。
      setSeatDc(room, me.seat, true);
      if (connectedHumans(room) === 0) {
        if (room.cpuTimer) { clearTimeout(room.cpuTimer); room.cpuTimer = null; }
      } else {
        broadcastState(room);
        // dc席はCPU化しないので、その席の手番なら進行は止まり「再接続中…」のまま待機する。
      }
      scheduleRelease(room, me);
    }
  });
}

/* ---------- Origin 許可判定 ---------- */
function isOriginAllowed(origin, allowlist) {
  if (!allowlist || allowlist.length === 0) return true; // 未設定=ローカル開発（全許可）
  if (!origin) return true;                              // 非ブラウザ（テスト/CLI）
  if (allowlist.includes('*')) return true;
  return allowlist.includes(origin);
}

/* ---------- HTTPサーバに WebSocket を相乗りさせる ---------- */
function attachGameServer(httpServer, opts = {}) {
  installProcessGuards(); // プロセス全体の最後の砦（index.js 経由でもテスト経由でも有効に）
  // 起動時: 永続化済みの対戦を復元（有効時のみ。失敗してもサーバ起動は妨げない）。
  if (store.enabled && !opts.skipRestore) {
    store.loadAll().then((snaps) => {
      let n = 0; (snaps || []).forEach((s) => { try { if (restoreRoom(s)) n++; } catch (e) { /* skip */ } });
      if (n) { try { console.log('[dominion] 永続化から ' + n + ' 部屋を復元'); } catch (e) { /* noop */ } }
    }).catch(() => { /* noop */ });
  }
  const allowedOrigins = opts.allowedOrigins;
  if (opts.graceMs != null) GRACE_MS = opts.graceMs;
  if (opts.startedGraceMs != null) STARTED_GRACE_MS = opts.startedGraceMs;
  if (opts.cpuStepMs != null) CPU_STEP_MS = opts.cpuStepMs;
  if (opts.undoVoteMs != null) UNDO_VOTE_MS = opts.undoVoteMs;
  if (opts.startActive != null) START_ACTIVE = opts.startActive;
  const heartbeatMs = opts.heartbeatMs != null ? opts.heartbeatMs : HEARTBEAT_MS;
  // maxPayload: 巨大ペイロードでheap爆発→プロセス死を防ぐ（正規メッセージは数KB）。
  const maxPayload = opts.maxPayload != null ? opts.maxPayload : 64 * 1024;
  const wss = new WebSocketServer({ noServer: true, maxPayload });
  wss.on('error', (err) => { try { console.error('[dominion] wss error:', (err && err.message) || err); } catch (e) { /* noop */ } });
  httpServer.on('upgrade', (req, socket, head) => {
    // upgrade中のrawソケットにも 'error' を付けておく（ハンドシェイク中のリセットで落とさない）。
    socket.on('error', (err) => { try { console.error('[dominion] upgrade socket error:', (err && err.code) || err); } catch (e) { /* noop */ } });
    let pathname = '/';
    try { pathname = new URL(req.url || '/', 'http://localhost').pathname; } catch (e) { /* noop */ }
    if (pathname !== WS_PATH) { try { socket.destroy(); } catch (e) { /* noop */ } return; }
    if (!isOriginAllowed(req.headers.origin, allowedOrigins)) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); } catch (e) { /* noop */ } return;
    }
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
        handleConnection(ws);
      });
    } catch (e) { try { socket.destroy(); } catch (e2) { /* noop */ } }
  });

  // 死活監視：応答の無い（半開き）ソケットを検出して切断扱いにする。
  // WebSocketプロトコルのping/pongを送り、前回からpongが無ければ terminate する。
  const hb = setInterval(() => {
    wss.clients.forEach((ws) => {
      try {
        if (ws.isAlive === false) { ws.terminate(); return; }
        ws.isAlive = false;
        ws.ping();
      } catch (e) { /* noop */ }
    });
  }, heartbeatMs);
  if (hb.unref) hb.unref();
  const stopHb = () => clearInterval(hb);
  wss.on('close', stopHb);
  httpServer.on('close', stopHb); // noServer では wss 'close' が発火しないため、httpの閉鎖でも確実に止める
  return wss;
}

// 診断用: 永続化が有効か・部屋数を返す（/status で公開）
function status() { return { persist: !!store.enabled, rooms: rooms.size }; }

module.exports = { attachGameServer, installProcessGuards, WS_PATH, isOriginAllowed, rooms, roomSnapshot, restoreRoom, status, __reset: () => { for (const r of rooms.values()) destroyRoom(r); rooms.clear(); } };
