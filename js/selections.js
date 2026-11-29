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
  // 必須条件と除外は厳守。量の指定は候補集合内での抽選傾向として扱う。
  D.MIX_DETAIL_FIELDS = [
    { key: 'attack', label: '妨害カード' }, { key: 'draw', label: 'ドロー' },
    { key: 'actions', label: 'アクション追加' }, { key: 'trash', label: '廃棄・圧縮' },
    { key: 'money', label: 'お金を増やす効果' }, { key: 'gain', label: '購入・獲得' },
  ];
  D.normalizeMixOptions = function (input) {
    const v = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const out = { mode: v.mode === 'balanced' ? 'balanced' : 'random',
      simple: v.simple === true, noAttacks: v.noAttacks === true, reaction: v.reaction === true,
      cost: ['low', 'balanced', 'high'].includes(v.cost) ? v.cost : 'random' };
    D.MIX_DETAIL_FIELDS.forEach((f) => { out[f.key] = ['low', 'normal', 'high'].includes(v[f.key]) ? v[f.key] : 'random'; });
    return out;
  };
  // 個別に内容を確認した平易なカード＋数値ボーナスのみのカードを採用。
  // 未分類の特殊処理を、文章が短いという理由だけでシンプル扱いしない。
  D.SIMPLE_KINGDOM_IDS = ('cellar chapel moat harbinger merchant vassal village workshop woodcutter bureaucrat gardens militia moneylender poacher remodel smithy festival laboratory market witch ' +
    'courtyard pawn shanty_town steward baron ironworks mining_village conspirator duke harem nobles wishing_well bridge ' +
    'caravan fishing_village warehouse wharf bazaar merchant_ship workers_village quarry counting_house hamlet fortune_teller farming_village menagerie fairgrounds oasis scheme stables cartographer highway mountain_village spice_merchant').split(' ');
  const simpleIds = new Set(D.SIMPLE_KINGDOM_IDS), profiles = new Map();
  const notCompression = new Set(('bandit swindler lurker corsair possession mint horn_of_plenty fools_gold nomads trail fortress ' +
    'feodum hunting_grounds market_square marauder pillage rogue knights poor_house peasant page teacher disciple vampire changeling pixie necromancer research acting_troupe ' +
    'old_witch thief pirate_ship noble_brigand').split(' '));
  function pileMembers(id) {
    return [...new Set([id].concat(Object.keys(D.SPLIT_PILES).filter((c) => D.SPLIT_PILES[c] === id),
      D.ALLIES_SPLIT_PILES[id] || [], id === 'knights' || id === 'castles' ? D.POOLS[id] || [] : []))];
  }
  D.kingdomCardProfile = function (id) {
    if (profiles.has(id)) return profiles.get(id);
    const members = pileMembers(id), card = D.CARDS[id] || {}, rows = members.map((c) => D.CARDS[c] || {});
    const text = rows.map((c) => (c.text || '').normalize('NFKC')).join('\n');
    const bonus = (unit, n) => [...text.matchAll(new RegExp('\\+\\s*(\\d+)\\s*' + unit, 'g'))].some((m) => +m[1] >= n);
    const pure = members.length === 1 && !card.potion && !card.debt &&
      (card.types || []).every((t) => ['action', 'treasure', 'victory'].includes(t)) &&
      /^(?:\s*\+\s*\d+\s*(?:カード|アクション|購入|コイン)[\s、。]*)+$/.test(text);
    const out = Object.freeze({
      attack: rows.some((c) => (c.types || []).includes('attack')),
      reaction: rows.some((c) => (c.types || []).includes('reaction')),
      draw: bonus('カード', 2) || /(?:枚になるまで|枚まで|枚引く|枚を引く)/.test(text),
      actions: bonus('アクション', 2),
      trash: members.some((c) => !notCompression.has(c) && /(?:手札|デッキ|山札)[^\n。]*廃棄|好きな枚数[^\n。]*廃棄/.test(((D.CARDS[c] || {}).text || '').normalize('NFKC'))),
      money: bonus('コイン', 1) || /コイン\s*\+?\s*[1-9]|[1-9]\s*コインを生む|\+\s*\d+\s*財源/.test(text),
      gain: bonus('購入', 1) || /獲得/.test(text.replace(/他のプレイヤー[^\n。]*|(?:これ|このカード)を獲得したとき[^\n。]*/g, '')),
      simple: members.length === 1 && (simpleIds.has(id) || pure),
      cost: (card.cost || 0) + (card.potion ? 2 : 0) + (card.debt || 0),
    });
    profiles.set(id, out); return out;
  };
  const plans = new Map();
  function drawPlan(id, requirements, excluded, options) {
    const opt = D.normalizeMixOptions(options), req = D.normalizeKingdomRequirements(requirements);
    const pool = D.kingdomPoolForSet(id, excluded);
    if (!pool) return null;
    const candidates = pool.filter((c) => (!opt.simple || D.kingdomCardProfile(c).simple) && (!opt.noAttacks || !D.kingdomCardProfile(c).attack));
    const key = JSON.stringify([candidates, req, opt.reaction]);
    if (plans.has(key)) return plans.get(key);
    const rules = D.KINGDOM_REQUIREMENTS.filter((r) => req[r.key]).map((r) => (c) => D.kingdomCardMeetsRequirement(c, r.key));
    if (opt.reaction) rules.push((c) => D.kingdomCardProfile(c).reaction);
    const size = 1 << rules.length, full = size - 1;
    const masks = candidates.map((c) => rules.reduce((bits, r, i) => bits | (r(c) ? 1 << i : 0), 0));
    let problem = '';
    if (candidates.length < 10) problem = '条件に合う抽選候補が' + candidates.length + '種類です。10種類以上になるよう拡張を追加するか、除外・シンプルなどの条件を見直してください。';
    else if (D.KINGDOM_REQUIREMENTS.some((r) => req[r.key] && !candidates.some((c) => D.kingdomCardMeetsRequirement(c, r.key))))
      problem = '選んだ拡張・詳細設定ではカードの必須条件を満たせません。条件を変更してください。';
    else if (opt.reaction && !candidates.some((c) => D.kingdomCardProfile(c).reaction))
      problem = '条件に合うリアクションカードがありません。拡張を追加するか、条件を変更してください。';
    // dp[i][k,mask] = i番目以降からk枚選び、必要な効果maskを覆う組合せ数。
    // これを使い、完全ランダムでは条件を満たす全組合せを等確率で抽選する。
    const dp = [];
    if (!problem) {
      dp[candidates.length] = new Float64Array(11 * size); dp[candidates.length][0] = 1;
      for (let i = candidates.length - 1; i >= 0; i--) {
        const row = dp[i] = new Float64Array(11 * size), next = dp[i + 1]; row[0] = 1;
        for (let k = 1; k <= Math.min(10, candidates.length - i); k++) for (let m = 0; m < size; m++)
          row[k * size + m] = next[k * size + m] + next[(k - 1) * size + (m & ~masks[i])];
      }
      if (!dp[0][10 * size + full]) problem = '指定した必須条件を王国10種類で同時に満たせません。条件を変更してください。';
    }
    const plan = { candidates, masks, size, full, dp, problem };
    if (plans.size >= 12) plans.delete(plans.keys().next().value);
    plans.set(key, plan); return plan;
  }
  function samplePlan(plan) {
    let count = 10, need = plan.full; const result = [];
    for (let i = 0; i < plan.candidates.length && count; i++) {
      const next = plan.dp[i + 1], take = next[(count - 1) * plan.size + (need & ~plan.masks[i])];
      const skip = next[count * plan.size + need];
      if (Math.random() * (take + skip) < take) { result.push(plan.candidates[i]); count--; need &= ~plan.masks[i]; }
    }
    return result;
  }
  function preferenceScore(cards, options) {
    const rows = cards.map(D.kingdomCardProfile), opt = D.normalizeMixOptions(options);
    let score = 0;
    const normal = { attack: 2, draw: 3, actions: 3, trash: 2, money: 4, gain: 3 };
    D.MIX_DETAIL_FIELDS.forEach((f) => {
      if (f.key === 'attack' && opt.noAttacks) return;
      const level = opt[f.key], count = rows.filter((p) => p[f.key]).length;
      if (level !== 'random') { const target = level === 'low' ? 1 : level === 'high' ? 5 : normal[f.key]; score += 3 * (count - target) ** 2; }
      else if (opt.mode === 'balanced') score += 0.15 * (count - normal[f.key]) ** 2;
    });
    const cost = opt.cost !== 'random' ? opt.cost : opt.mode === 'balanced' ? 'balanced' : null;
    if (cost) {
      const counts = [rows.filter((p) => p.cost <= 3).length, rows.filter((p) => p.cost >= 4 && p.cost <= 5).length, rows.filter((p) => p.cost >= 6).length];
      const target = cost === 'low' ? [6, 3, 1] : cost === 'high' ? [1, 4, 5] : [3, 5, 2];
      score += (opt.cost === 'random' ? 0.3 : 2) * counts.reduce((n, c, i) => n + (c - target[i]) ** 2, 0);
    }
    return score;
  }
  D.mixCandidateCount = (id, requirements, excluded, options) => {
    const plan = drawPlan(id, requirements, excluded, options); return plan ? plan.candidates.length : null;
  };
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
    return Object.assign({ setId: input.setId, requirements: D.normalizeKingdomRequirements(input.requirements), excluded: [...new Set(excluded)] },
      input.options ? { options: D.normalizeMixOptions(input.options) } : {});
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
  D.kingdomForSet = function (id, requirements, excluded, options) {
    const custom = D.parseCustomSet(id);
    if (custom) return custom.kingdom.slice();
    const plan = drawPlan(id, requirements == null ? { actions: false, cards: false, buys: false } : requirements, excluded, options);
    if (plan) {
      if (plan.problem) throw new Error(plan.problem);
      const opt = D.normalizeMixOptions(options);
      const tuned = opt.mode === 'balanced' || opt.cost !== 'random' || D.MIX_DETAIL_FIELDS.some((f) => opt[f.key] !== 'random' && !(f.key === 'attack' && opt.noAttacks));
      let best, score = Infinity;
      for (let n = 0; n < (tuned ? 96 : 1); n++) {
        const sample = samplePlan(plan), value = preferenceScore(sample, opt);
        if (value < score) { best = sample; score = value; }
      }
      return best.sort((a, b) => D.CARDS[a].cost - D.CARDS[b].cost || a.localeCompare(b));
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
  D.selectionProblem = function (id, requirements, excluded, options) {
    const plan = drawPlan(id, requirements, excluded, options);
    return plan ? plan.problem : '';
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
