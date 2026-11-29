const assert = require('node:assert/strict');
const D = require('../js/cards');
require('../js/engine'); require('../js/cpu');
function buy(deck, coins, overrides) {
  const state = D.engine.createInitialState([{ name: 'CPU', isCpu: true, level: 'hard' }, { name: '相手' }],
    ['harbinger', 'village', 'smithy', 'laboratory', 'market', 'moat', 'militia', 'cellar', 'workshop', 'festival'], { startActive: 0 });
  state.players[0].deck = deck.slice(); state.players[0].hand = []; state.players[0].discard = []; state.players[0].inPlay = [];
  Object.assign(state.turn, { phase: 'buy', coins, buys: 1, actions: 0 });
  if (overrides) overrides(state);
  const before = JSON.stringify(state), action = D.cpu.decide(state);
  assert.equal(JSON.stringify(state), before, '判断で盤面を書き換えない');
  if (action.type === 'BUY') assert(D.engine.canBuyCard(state, 0, action.card), '購入可能なカードだけを提案');
  return action;
}
let chapel = D.engine.createInitialState([{ name: 'CPU', isCpu: true, level: 'hard' }, { name: '相手' }], D.KINGDOM, { startActive: 0 });
chapel.players[0].hand = ['chapel', 'curse', 'estate', 'gold'];
chapel = D.engine.reduce(chapel, { type: 'PLAY_ACTION', card: 'chapel' });
const trash = D.cpu.decide(chapel);
assert.equal(trash.type, 'CHAPEL_RESOLVE');
assert(trash.cards.includes('curse') && trash.cards.includes('estate') && !trash.cards.includes('gold'), '圧縮では不要札を優先する');
assert.equal(buy(['silver', 'silver', 'smithy', 'smithy', 'copper', 'estate'], 3).card, 'village', 'ドローに対して不足する追加アクションを補う');
assert.equal(buy(['silver', 'silver', 'village', 'smithy', 'copper', 'estate'], 5).card, 'laboratory', '余分な村ではなくドローを増やす');
assert.equal(buy(['village', 'village', 'village', 'smithy', 'silver', 'copper'], 6).card, 'gold', '金量が足りないうちは金貨を優先');
assert.equal(buy(['silver', 'silver', 'village', 'smithy'], 8).card, 'province', '勝利点の購入を部品で妨げない');
console.log('CPU組合せ: 不要札の廃棄準備・村とドローの比率・購入力・勝利点・合法手・読み取り専用 OK');
