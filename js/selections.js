/* 保存・共有する王国設定の正本。ブラウザとサーバで同じ検証を使う。 */
(function () {
  const root = typeof window !== 'undefined' ? window : globalThis;
  const D = root.DOM;
  const kinds = ['landmark', 'event', 'project', 'way', 'trait'];
  D.STARTER_SETS = [
    { id: 'basic', name: '基本王国セット', desc: '基本セットの定番カード10種類' },
    { id: 'intrigue', name: '陰謀セット', desc: '選択式の効果やコンボを楽しむ10種類' },
    { id: 'starter-mix', name: '初心者ミックスセット', desc: '基本と陰謀をやさしく組み合わせた10種類' },
  ];
  function canonical(ids) {
    return [...new Set((ids || []).map((id) => D.SPLIT_PILES[id] || id))];
  }
  const playable = canonical(Object.keys(D.MIX_KINGDOM_POOLS).flatMap((p) => D.POOLS[p] || [])
    .concat(D.CARD_SETS.flatMap((s) => s.kingdom || [])));
  D.PRESET_CARD_IDS = playable;
  D.isValidSelectionSet = function (id) {
    if (typeof id !== 'string' || id.length > 1200) return false;
    if (D.CARD_SETS.some((s) => s.id === id)) return true;
    if (D.parseCustomSet(id)) return true;
    if (!D.isMixSet(id) || !/^mix:[a-z0-9_]+(,[a-z0-9_]+)*(:[0-2](:[a-z0-9_-]+(,[a-z0-9_-]+)*)?)?$/.test(id)) return false;
    const m = D.parseMixSet(id), parts = id.slice(4).split(':');
    return m.pools.length > 0 && parts[0].split(',').every((p) => Object.hasOwn(D.MIX_KINGDOM_POOLS, p)) &&
      (!parts[2] || parts[2].split(',').every((p) => Object.hasOwn(D.MIX_LANDSCAPE_POOLS, p)));
  };
  D.parseCustomSet = function (id) {
    if (typeof id !== 'string' || id.length > 1200 || !/^custom:[a-z0-9_]+(,[a-z0-9_]+)*(:[a-z0-9_,]*)?$/.test(id)) return null;
    const parts = id.slice(7).split(':'), kingdom = parts[0].split(','), landscapes = parts[1] ? parts[1].split(',') : [];
    if (kingdom.length !== 10 || new Set(kingdom).size !== 10 || kingdom.some((c) => !playable.includes(c))) return null;
    if (landscapes.length > 2 || new Set(landscapes).size !== landscapes.length || landscapes.some((c) => !D.LANDSCAPES[c] || !kinds.includes(D.LANDSCAPES[c].kind))) return null;
    return { kingdom, landscapes };
  };
  D.makeCustomSet = function (kingdom, landscapes) {
    const id = 'custom:' + (kingdom || []).join(',') + ((landscapes || []).length ? ':' + landscapes.join(',') : '');
    if (!D.parseCustomSet(id)) throw new Error('王国カードを重複なしで10種類、横型カードは2種類まで選んでください。');
    return id;
  };
  D.normalizeSelection = function (input) {
    if (!input || !D.isValidSelectionSet(input.setId)) throw new Error('使う王国カードの設定が正しくありません。');
    const excluded = input.excluded || [];
    if (!Array.isArray(excluded) || excluded.length > 700 || excluded.some((c) => !playable.includes(c))) throw new Error('除外カードの設定が正しくありません。');
    return { setId: input.setId, requirements: D.normalizeKingdomRequirements(input.requirements), excluded: [...new Set(excluded)] };
  };
  D.normalizePreset = function (input) {
    if (!input || typeof input.id !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(input.id)) throw new Error('保存データのIDが正しくありません。');
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 40) throw new Error('保存名を1〜40文字で入力してください。');
    return Object.assign({ id: input.id, name: input.name.trim() }, D.normalizeSelection(input));
  };
  const oldPool = D.kingdomPoolForSet;
  D.kingdomPoolForSet = function (id, excluded) {
    const pool = oldPool(id);
    return pool ? pool.filter((c) => !(excluded || []).includes(c)) : null;
  };
  const oldKingdom = D.kingdomForSet;
  D.kingdomForSet = function (id, requirements, excluded) {
    const custom = D.parseCustomSet(id);
    if (custom) return custom.kingdom.slice();
    const pool = D.kingdomPoolForSet(id, excluded);
    if (pool) {
      if (pool.length < 10) throw new Error('抽選候補が10種類未満です。拡張を追加するか、除外を減らしてください。');
      return D.randomKingdom(10, pool, requirements == null ? null : D.normalizeKingdomRequirements(requirements));
    }
    return oldKingdom(id, requirements);
  };
  const oldMissing = D.missingKingdomRequirements;
  D.missingKingdomRequirements = function (id, requirements, excluded) {
    const pool = D.kingdomPoolForSet(id, excluded);
    if (!pool) return oldMissing(id, requirements);
    const options = D.normalizeKingdomRequirements(requirements);
    return D.KINGDOM_REQUIREMENTS.filter((r) => options[r.key] && !pool.some((c) => D.kingdomCardMeetsRequirement(c, r.key)));
  };
  D.selectionProblem = function (id, requirements, excluded) {
    const pool = D.kingdomPoolForSet(id, excluded);
    if (pool && pool.length < 10) return '抽選候補が10種類未満です。拡張を追加するか、除外を減らしてください。';
    return D.missingKingdomRequirements(id, requirements, excluded).length ? '選んだ拡張・除外条件ではカードの必須条件を満たせません。条件を変更してください。' : '';
  };
  const oldLandscapes = D.landscapesForSet;
  D.landscapesForSet = function (id) {
    const custom = D.parseCustomSet(id);
    if (!custom) return oldLandscapes(id);
    const result = { landmarks: [], events: [], projects: [], ways: [], traits: [] };
    custom.landscapes.forEach((c) => result[D.LANDSCAPES[c].kind + 's'].push(c));
    return result;
  };
  const oldName = D.setDisplayName;
  D.setDisplayName = (id) => D.parseCustomSet(id) ? '保存したカードセット' : oldName(id);
  if (typeof module !== 'undefined' && module.exports) module.exports = D;
})();
