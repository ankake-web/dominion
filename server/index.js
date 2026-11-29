// ============================================================
// server/index.js — ドミニオン オンライン対戦サーバ 起動エントリ
// ============================================================
//
// Render などの Node ホスティングで単体起動する:
//   npm start    (= node server/index.js)
//
// 環境変数:
//   PORT             … listen ポート。ホスティングが注入する。未設定ならローカル用 8787。
//   ALLOWED_ORIGINS  … 接続を許可する Origin（カンマ区切り）。本番は GitHub Pages の
//                      オリジン（例 https://<user>.github.io）を設定する。未設定=全許可。

const http = require('node:http');
const { attachGameServer, installProcessGuards, status } = require('./gameServer');
const { createAccountHandler } = require('./accounts');

// プロセスごと落とさない最後の砦。Render で落ちると in-memory の全対戦が消えて復帰不能になるため、
// 未処理例外/Rejection はログに残して稼働を継続する（uncaughtException/unhandledRejection を捕捉）。
// 起動直後から有効化（attachGameServer 内でも冪等に呼ばれる）。
installProcessGuards();

const PORT = Number(process.env.PORT) || 8787;
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
  : [];

// ヘルスチェック（Render の healthCheckPath）と、無料枠スリープからの復帰アクセス用。
const accountHandler = createAccountHandler({ allowedOrigins, enabled: process.env.DOMINION_ACCOUNTS_ENABLED === 'true' });
const httpServer = http.createServer(async (req, res) => {
  if (await accountHandler(req, res)) return;
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  // 診断: 永続化が有効か（env設定の効き確認用）と部屋数
  if (req.method === 'GET' && req.url === '/status') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(status()));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

attachGameServer(httpServer, { allowedOrigins });

httpServer.listen(PORT, () => {
  console.log(`[dominion] WebSocket server listening on :${PORT} (path /ws)`);
  console.log(`[dominion] allowed origins: ${allowedOrigins.length ? allowedOrigins.join(', ') : '(all — dev)'}`);
});
