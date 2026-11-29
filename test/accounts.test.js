const assert = require('node:assert/strict');
const http = require('node:http');
const { createAccountHandler, createAccountStorage } = require('../server/accounts');
const D = require('../js/cards');
require('../js/selections');

function memoryStorage() {
  const data = new Map(); let now = 0;
  return {
    enabled: true, data,
    async get(key) { const row = data.get(key); return row && (!row.until || row.until > now) ? structuredClone(row.value) : null; },
    async put(key, value, ttl) { data.set(key, { value: structuredClone(value), until: ttl ? now + ttl : 0 }); },
    async insert(key, value) { if (await this.get(key)) return false; await this.put(key, value); return true; },
    async del(...keys) { keys.forEach((key) => data.delete(key)); },
    async compareAndPut(key, revision, value) {
      const row = data.get(key); if ((row ? row.value.revision : 0) !== revision) return false;
      data.set(key, { value: structuredClone(value), until: 0 }); return true;
    },
    expire() { now += 31 * 24 * 60 * 60; },
  };
}
async function start(storage, enabled = true) {
  const handler = createAccountHandler({ storage, enabled, allowedOrigins: ['https://example.com'] });
  const server = http.createServer(async (req, res) => { if (!await handler(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/account';
  return { server, base };
}
async function call(base, route, method = 'GET', body, token, origin = 'https://example.com') {
  const response = await fetch(base + route, {
    method, headers: { Origin: origin, 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, data: response.status === 204 ? null : await response.json() };
}
async function run() {
  const originalFetch = global.fetch, oldUrl = process.env.UPSTASH_REDIS_REST_URL, oldToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    process.env.UPSTASH_REDIS_REST_URL = 'https://private-host.example'; process.env.UPSTASH_REDIS_REST_TOKEN = 'private-token';
    global.fetch = async () => { throw Object.assign(new Error('private details'), { cause: { code: 'ENOTFOUND' } }); };
    await assert.rejects(createAccountStorage().get('probe'), (e) => e.code === 'STORE_NETWORK_ENOTFOUND' && !e.message.includes('private'));
  } finally {
    global.fetch = originalFetch;
    if (oldUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = oldUrl;
    if (oldToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = oldToken;
  }
  const store = memoryStorage(), a = await start(store), b = await start(store), disabled = await start({ enabled: false });
  const paused = await start({ enabled: true, insert() { throw Error('保留中は保存先へアクセスしない'); } }, false);
  try {
    assert.equal((await call(paused.base, '/status')).data.available, false);
    assert.equal((await call(paused.base, '/register', 'POST', { username: 'player_a', password: 'test-password-12345' })).status, 503);
    assert.equal((await call(disabled.base, '/status')).data.available, false);
    assert.equal((await call(disabled.base, '/login', 'POST', {})).status, 503);
    assert.equal((await call(a.base, '/status', 'GET', undefined, undefined, 'https://evil.example')).status, 403);
    assert.equal((await call(a.base, '/status', 'OPTIONS')).status, 204);
    assert.equal((await call(a.base, '/register', 'POST', { username: 'player_a', password: 'short' })).status, 400);
    const password = 'test-password-12345';
    const register = await call(a.base, '/register', 'POST', { username: 'player_a', password });
    assert.equal(register.status, 200);
    assert.equal(register.headers.get('cache-control'), 'no-store');
    assert.equal(register.headers.get('access-control-allow-origin'), 'https://example.com');
    const token = register.data.token;
    assert.equal(token.length, 43);
    assert(!JSON.stringify(register.data).includes('password'));
    assert(!JSON.stringify([...store.data]).includes(password), '平文パスワードを保存しない');
    assert(![...store.data.keys()].some((key) => key.includes(token)), '認証トークンそのものを保存キーにしない');
    assert.equal((await call(a.base, '/register', 'POST', { username: 'PLAYER_A', password })).status, 409);
    assert.equal((await call(a.base, '/login', 'POST', { username: 'player_a', password: 'different-password' })).status, 401);
    assert.equal((await call(a.base, '/me')).status, 401);
    assert.equal((await call(a.base, '/me', 'GET', undefined, token)).data.user.username, 'player_a');

    const preset = { id: 'preset_001', name: 'いつもの海辺', setId: 'mix:basic,seaside:2:ev-adventures',
      requirements: { actions: true, cards: false, buys: true }, excluded: ['smithy'] };
    let result = await call(a.base, '/presets', 'PUT', { revision: 0, presets: [preset] }, token);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.presets, [preset]);
    const secondDevice = await call(b.base, '/login', 'POST', { username: 'player_a', password });
    assert.equal(secondDevice.status, 200);
    const secondToken = secondDevice.data.token;
    assert.equal((await call(b.base, '/presets', 'GET', undefined, secondToken)).data.presets[0].name, preset.name, '別端末・別サーバでも同じ保存設定');
    result = await call(b.base, '/presets', 'PUT', { revision: 0, presets: [] }, secondToken);
    assert.equal(result.status, 409, '古い版で他端末の変更を上書きしない');
    const other = await call(a.base, '/register', 'POST', { username: 'player_b', password });
    assert.equal((await call(a.base, '/presets', 'GET', undefined, other.data.token)).data.presets.length, 0, '他人の設定を取得しない');

    const custom = D.makeCustomSet(D.KINGDOM, ['borrow']);
    const fixed = { id: 'preset_002', name: '固定のカード', setId: custom, requirements: D.normalizeKingdomRequirements(), excluded: [] };
    result = await call(a.base, '/presets', 'PUT', { revision: 1, presets: [preset, fixed] }, token);
    assert.equal(result.status, 200);
    assert.deepEqual(D.kingdomForSet(result.data.presets[1].setId), D.KINGDOM);
    assert.deepEqual(D.landscapesForSet(custom).events, ['borrow']);
    const bad = { ...preset, setId: 'custom:copper,silver,gold' };
    assert.equal((await call(a.base, '/presets', 'PUT', { revision: 2, presets: [bad] }, token)).status, 400);
    assert.equal((await call(a.base, '/presets', 'PUT', { revision: 2, presets: [preset, preset] }, token)).status, 400);
    assert.equal((await call(a.base, '/presets', 'PUT', { revision: 2, presets: [{ ...preset, excluded: ['wish'] }] }, token)).status, 400);
    const races = await Promise.all([
      call(a.base, '/presets', 'PUT', { revision: 2, presets: [preset] }, token),
      call(b.base, '/presets', 'PUT', { revision: 2, presets: [fixed] }, secondToken),
    ]);
    assert.deepEqual(races.map((r) => r.status).sort(), [200, 409], '同時変更でも片方を黙って消さない');
    await call(a.base, '/logout', 'POST', {}, token);
    assert.equal((await call(a.base, '/me', 'GET', undefined, token)).status, 401);
    assert.equal((await call(b.base, '/me', 'GET', undefined, secondToken)).status, 200);
    store.expire();
    assert.equal((await call(b.base, '/me', 'GET', undefined, secondToken)).status, 401, '期限切れセッションは拒否');
    assert((await store.get([...store.data.keys()].find((k) => k.startsWith('dom:presets:')))).presets.length, '保存設定はセッション期限後も残る');
    const fresh = await call(a.base, '/login', 'POST', { username: 'player_a', password });
    const another = await call(b.base, '/login', 'POST', { username: 'player_a', password });
    assert.equal((await call(a.base, '', 'DELETE', undefined, fresh.data.token)).status, 200);
    assert.equal((await call(b.base, '/me', 'GET', undefined, another.data.token)).status, 401, '削除後は別端末のセッションも利用不可');
    assert.equal((await call(a.base, '/login', 'POST', { username: 'player_a', password })).status, 401);
    console.log('アカウント: 認証・安全な保存・アカウント分離・別端末同期・競合・固定王国・期限切れ OK');
  } finally {
    for (const s of [a, b, disabled, paused]) { s.server.close(); s.server.closeAllConnections(); }
  }
}
run().catch((e) => { console.error(e); process.exitCode = 1; });
