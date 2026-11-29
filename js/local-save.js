/* CPU戦の盤面をこの端末へ保存する。オンラインの秘匿状態は保存しない。 */
(function () {
  const D = window.DOM;
  const key = 'dominion-local-game-v1';
  function valid(state) {
    if (!state || state.gameOver || !Array.isArray(state.players) || state.players.length < 2 || state.players.length > 4) return false;
    if (!state.turn || !Number.isInteger(state.turn.active) || !state.players[state.turn.active] || !['action', 'buy', 'night', 'cleanup'].includes(state.turn.phase)) return false;
    if (!Array.isArray(state.kingdom) || state.kingdom.some((id) => !D.CARDS[id]) || !state.supply) return false;
    return state.players.every((p) => ['hand', 'deck', 'discard', 'inPlay'].every((z) => Array.isArray(p[z]) && p[z].every((id) => !!D.CARDS[id])));
  }
  D.localGame = {
    error: '',
    load() {
      try {
        const row = JSON.parse(localStorage.getItem(key) || 'null');
        return row && row.schema === 1 && valid(row.state) && Array.isArray(row.configs) ? row : null;
      } catch (e) { return null; }
    },
    save(row) {
      try {
        if (!valid(row.state)) { if (row.state && row.state.gameOver) localStorage.removeItem(key); return; }
        localStorage.setItem(key, JSON.stringify(Object.assign({}, row, { schema: 1, savedAt: Date.now() })));
        this.error = '';
      } catch (e) { this.error = 'この端末に途中保存できませんでした。ブラウザの空き容量や保存設定を確認してください。'; }
    },
    clear() { try { localStorage.removeItem(key); } catch (e) { /* noop */ } },
  };
})();
