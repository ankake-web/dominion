// 専用アカウントと個人プリセット。既存のUpstash接続を使い、認証情報は平文保存しない。
'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);
const D = require('../js/cards');
require('../js/selections');
const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');
const TTL = 30 * 24 * 60 * 60;
const CAS = "local s=redis.call('GET',KEYS[1]); local r=0; if s then r=cjson.decode(s).revision end; if r~=tonumber(ARGV[1]) then return 0 end; redis.call('SET',KEYS[1],ARGV[2]); return 1";

function createAccountStorage() {
  const url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return { enabled: false };
  const failure = (code) => Object.assign(new Error('保存先に接続できません。少し待って再試行してください。'), { code });
  async function command(args) {
    let response;
    try {
      response = await fetch(url.trim().replace(/\/+$/, ''), {
        method: 'POST', headers: { Authorization: 'Bearer ' + token.trim(), 'Content-Type': 'application/json' },
        body: JSON.stringify(args), signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      const cause = e.cause && e.cause.code || e.code;
      const known = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ERR_INVALID_URL', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED'];
      throw failure(e.name === 'TimeoutError' ? 'STORE_TIMEOUT' : 'STORE_NETWORK' + (known.includes(cause) ? '_' + cause : ''));
    }
    if (!response.ok) throw failure('STORE_HTTP_' + response.status);
    let result;
    try { result = await response.json(); } catch (e) { throw failure('STORE_RESPONSE'); }
    if (result.error) throw failure('STORE_COMMAND');
    return result.result;
  }
  return {
    enabled: true,
    get: (key) => command(['GET', key]).then((s) => s ? JSON.parse(s) : null),
    put: (key, value, ttl) => command(['SET', key, JSON.stringify(value), ...(ttl ? ['EX', ttl] : [])]),
    insert: (key, value) => command(['SET', key, JSON.stringify(value), 'NX']).then((v) => v === 'OK'),
    del: (...keys) => command(['DEL', ...keys]),
    compareAndPut: (key, revision, value) => command(['EVAL', CAS, 1, key, revision, JSON.stringify(value)]).then((v) => v === 1),
  };
}
function username(value) {
  if (typeof value !== 'string') return null;
  const name = value.normalize('NFKC').trim().toLowerCase();
  return /^[\p{L}\p{N}_-]{2,24}$/u.test(name) ? name : null;
}
function validPassword(value) { return typeof value === 'string' && value.length >= 12 && value.length <= 128; }
async function passwordHash(password, salt) {
  return (await scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 })).toString('hex');
}
function createAccountHandler({ storage = createAccountStorage(), allowedOrigins = [], enabled = true } = {}) {
  const rates = new Map(); let working = 0;
  const dummySalt = crypto.randomBytes(16).toString('hex');
  function limit(key, max, period) {
    const now = Date.now(); let row = rates.get(key);
    if (!row || row.until <= now) { row = { count: 0, until: now + period }; rates.set(key, row); }
    if (rates.size > 5000) rates.delete(rates.keys().next().value);
    return ++row.count <= max;
  }
  return async function handle(req, res) {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!pathname.startsWith('/api/account')) return false;
    const origin = req.headers.origin;
    const isLocal = origin && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const permitted = !origin || allowedOrigins.includes(origin) || (!allowedOrigins.length && (isLocal || origin === 'https://ankake-web.github.io'));
    const send = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(value));
    };
    if (!permitted) { send(403, { error: 'この接続元からは利用できません。' }); return true; }
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.writeHead(204); res.end(); return true;
    }
    if (pathname === '/api/account/status' && req.method === 'GET') { send(200, { available: enabled && !!storage.enabled }); return true; }
    if (!enabled) { send(503, { error: 'アカウント機能は現在利用できません。' }); return true; }
    if (!storage.enabled) { send(503, { error: 'アカウントの保存先がまだ設定されていません。' }); return true; }
    try {
      const ip = req.socket.remoteAddress || 'unknown';
      if (!limit('ip:' + ip, 240, 60000)) { send(429, { error: '操作が多すぎます。少し待って再試行してください。' }); return true; }
      let body = {};
      if (['POST', 'PUT'].includes(req.method)) {
        if (!(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) { send(415, { error: 'JSON形式で送信してください。' }); return true; }
        let bytes = 0, chunks = [];
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 262144) { send(413, { error: '保存する設定が大きすぎます。' }); return true; }
          chunks.push(chunk);
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch (e) { send(400, { error: '送信データが正しくありません。' }); return true; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) { send(400, { error: '送信データが正しくありません。' }); return true; }
      }
      if (['/api/account/register', '/api/account/login'].includes(pathname) && req.method === 'POST') {
        const name = username(body.username);
        if (!name || !validPassword(body.password)) { send(400, { error: '名前は2〜24文字の文字・数字・_・-、パスワードは12〜128文字で入力してください。' }); return true; }
        if (!limit('auth:' + name, 12, 15 * 60000) || !limit('auth-ip:' + ip, 60, 15 * 60000) || working >= 3) {
          send(429, { error: 'ログインの試行が多すぎます。しばらく待ってください。' }); return true;
        }
        working++;
        let user;
        const accountKey = 'dom:account:' + hash(name);
        try {
          if (pathname.endsWith('/register')) {
            const salt = crypto.randomBytes(16).toString('hex');
            user = { id: crypto.randomUUID(), username: name, salt, passwordHash: await passwordHash(body.password, salt) };
            if (!await storage.insert(accountKey, user)) { send(409, { error: 'その名前はすでに使われています。' }); return true; }
          } else {
            user = await storage.get(accountKey);
            const computed = await passwordHash(body.password, user ? user.salt : dummySalt);
            const expected = user && /^[a-f0-9]{128}$/.test(user.passwordHash) ? Buffer.from(user.passwordHash, 'hex') : Buffer.alloc(64);
            if (!crypto.timingSafeEqual(Buffer.from(computed, 'hex'), expected) || !user) { send(401, { error: '名前またはパスワードが違います。' }); return true; }
          }
        } finally { working--; }
        const token = crypto.randomBytes(32).toString('base64url');
        await storage.put('dom:session:' + hash(token), { id: user.id, accountKey }, TTL);
        send(200, { token, user: { id: user.id, username: user.username } }); return true;
      }
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
      const sessionKey = match ? 'dom:session:' + hash(match[1]) : null;
      const session = sessionKey ? await storage.get(sessionKey) : null;
      const accountKey = session ? session.accountKey : null;
      const identity = accountKey ? await storage.get(accountKey) : null;
      if (!session || !identity || identity.id !== session.id) {
        if (sessionKey) await storage.del(sessionKey);
        send(401, { error: 'ログインしてください。' }); return true;
      }
      const user = { id: identity.id, username: identity.username };
      if (pathname === '/api/account/logout' && req.method === 'POST') { await storage.del(sessionKey); send(200, { ok: true }); return true; }
      if (pathname === '/api/account/me' && req.method === 'GET') { send(200, { user }); return true; }
      const profileKey = 'dom:presets:' + user.id;
      if (pathname === '/api/account' && req.method === 'DELETE') {
        await storage.del(accountKey, profileKey, sessionKey); send(200, { ok: true }); return true;
      }
      if (pathname === '/api/account/presets' && req.method === 'GET') {
        send(200, await storage.get(profileKey) || { revision: 0, presets: [] }); return true;
      }
      if (pathname === '/api/account/presets' && req.method === 'PUT') {
        if (!Number.isInteger(body.revision) || body.revision < 0 || !Array.isArray(body.presets) || body.presets.length > 50) { send(400, { error: '保存できる設定は50件までです。' }); return true; }
        let presets;
        try { presets = body.presets.map(D.normalizePreset); } catch (e) { send(400, { error: e.message }); return true; }
        if (new Set(presets.map((p) => p.id)).size !== presets.length) { send(400, { error: '設定のIDが重複しています。' }); return true; }
        const result = { revision: body.revision + 1, presets };
        if (!await storage.compareAndPut(profileKey, body.revision, result)) {
          send(409, { error: '別の画面で設定が更新されました。最新の一覧を読み込んでからやり直してください。' }); return true;
        }
        send(200, result); return true;
      }
      send(404, { error: 'その操作は利用できません。' });
    } catch (e) {
      const code = /^(STORE_[A-Z0-9_]+|ERR_CRYPTO_[A-Z_]+)$/.test(e.code || '') ? e.code : 'ACCOUNT_OPERATION_FAILED';
      send(503, { error: '保存先に接続できません。少し待って再試行してください。', code });
    }
    return true;
  };
}
module.exports = { createAccountHandler, createAccountStorage, username, validPassword };
