export function releaseDay(value) {
  if (!value) return null;
  const iso = String(value).match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const korean = String(value).match(/(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/);
  if (korean) return `${korean[1]}-${korean[2].padStart(2, '0')}-${korean[3].padStart(2, '0')}`;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(parsed);
}

export function isSteamSearchApp(item) {
  return ['app', 'game'].includes(String(item?.type || '').toLowerCase());
}

export function classifyGameCategory(game, categories) {
  if (game.ai_category_name) {
    const aiCategory = categories.find((category) => category.name.toLocaleLowerCase() === String(game.ai_category_name).toLocaleLowerCase());
    if (aiCategory) return aiCategory.id;
  }
  const text = `${game.name} ${game.genres?.join(' ')} ${game.description || ''} ${game.steam_categories?.join(' ')}`.toLowerCase();
  const rules = [
    [/\b(rpg|role.?playing|jrpg|action rpg)\b|롤플레잉|역할.?수행/, 'RPG'],
    [/\b(survival|crafting|base building)\b|생존|제작|기지 건설/, '생존'],
    [/\b(adventure|exploration|story rich)\b|어드벤처|탐험|스토리 중심/, '어드벤처'],
    [/\b(strategy|tactical|turn.?based|grand strategy)\b|전략|전술/, '전략'],
  ];
  for (const [pattern, name] of rules) {
    const category = categories.find((item) => item.name === name);
    if (category && pattern.test(text)) return category.id;
  }
  const aliases = {
    Action: ['액션'], Adventure: ['어드벤처'], Casual: ['캐주얼'], Indie: ['인디'],
    'Massively Multiplayer': ['대규모 멀티플레이어'], Racing: ['레이싱'], RPG: ['롤플레잉'],
    Simulation: ['시뮬레이션'], Sports: ['스포츠'], Strategy: ['전략'], 생존: ['survival'],
  };
  const genres = (game.genres || []).map((genre) => String(genre).toLocaleLowerCase());
  const match = categories.find((category) => [category.name, ...(aliases[category.name] || [])]
    .some((name) => genres.includes(name.toLocaleLowerCase())));
  return match?.id ?? categories.find((item) => item.name === '기타')?.id ?? categories[0]?.id;
}

export function assessPhysicality(reviews) {
  const high = /difficult controls|hard to control|precise timing|twitch|reaction time|fast.?paced|combo|aiming|mechanically demanding|demanding combat|조작이 어렵|정밀한 조작|빠른 반응|타이밍|콤보|에임|피지컬/;
  const low = /easy to control|simple controls|relaxing|turn.?based|slow.?paced|조작이 쉬|간단한 조작|턴제|느긋/;
  let highCount = 0;
  let lowCount = 0;
  for (const review of reviews) {
    const text = String(review.review || '').toLowerCase();
    if (high.test(text)) highCount++;
    if (low.test(text)) lowCount++;
  }
  if (highCount + lowCount < 3) return { score: 0.5, confidence: 'low' };
  return {
    score: Math.max(0, Math.min(1, 0.5 + (highCount - lowCount) / (2 * (highCount + lowCount)))),
    confidence: highCount + lowCount >= 8 ? 'medium' : 'low',
  };
}

export function recommendationWeight(game, history, nowMs = Date.now()) {
  const entries = history.filter((entry) => Number(entry.app_id) === Number(game.app_id));
  const latest = entries.reduce((date, entry) => {
    const recommendedOn = entry.last_recommended_on ?? entry.recommended_on;
    const candidate = new Date(`${recommendedOn}T00:00:00+09:00`).getTime();
    return Number.isFinite(candidate) ? Math.max(date, candidate) : date;
  }, 0);
  const ageDays = latest ? Math.max(0, (nowMs - latest) / 86400000) : 3650;
  const recencyFactor = 0.15 + 0.85 * (1 - Math.exp(-ageDays / 45));
  const count = entries.reduce((sum, entry) => sum + Number(entry.recommendation_count ?? 1), 0);
  const countFactor = 1 / Math.sqrt(1 + count);
  const uncertainAnalysis = String(game.analysis_version || '').endsWith(':low');
  const physicalFactor = uncertainAnalysis ? 1 : 1.05 - 0.55 * (game.physicality_score ?? 0.5);
  return Math.max(0.02, recencyFactor * countFactor * physicalFactor);
}

export function selectDailyRecommendations({ games, categories, registeredIds = [], history = [], day, random = Math.random }) {
  const eligible = games.filter((game) => game.multiplayer === true
    && game.review_count >= 1000
    && game.positive_percent !== null && game.positive_percent >= 50
    && game.korean_supported === true);
  const relaxed = [
    eligible,
    games.filter((g) => g.multiplayer === true && g.review_count >= 500 && g.positive_percent !== null && g.positive_percent >= 50 && g.korean_supported === true),
    games.filter((g) => g.multiplayer === true && g.review_count >= 100 && g.positive_percent !== null && g.positive_percent >= 40 && g.korean_supported === true),
    games.filter((g) => g.multiplayer === true && g.review_count >= 100 && g.positive_percent !== null && g.positive_percent >= 40),
    games.filter((g) => g.multiplayer === true && g.review_count > 0 && g.positive_percent !== null && g.positive_percent > 0),
  ];
  const used = new Set(registeredIds.map(Number));
  const selected = [];

  function weightedPick(items, count) {
    const remaining = items.filter((game) => !used.has(Number(game.app_id)));
    const chosen = [];
    while (chosen.length < count && remaining.length) {
      const weights = remaining.map((game) => recommendationWeight(game, history));
      const total = weights.reduce((sum, value) => sum + value, 0);
      let cursor = random() * total;
      let index = 0;
      while (index < weights.length - 1 && (cursor -= weights[index]) > 0) index++;
      chosen.push(remaining.splice(index, 1)[0]);
    }
    return chosen;
  }

  for (const category of categories) {
    const isCategory = (game) => classifyGameCategory(game, categories) === category.id;
    const fresh = eligible.filter((game) => !used.has(Number(game.app_id))
      && isCategory(game) && releaseDay(game.release_date) === day && !game.release_coming_soon)
      .sort((a, b) => b.review_count - a.review_count).slice(0, 10);
    for (const game of fresh) {
      selected.push({ app_id: game.app_id, category_id: category.id, is_new_release: true, fallback_level: 0 });
      used.add(Number(game.app_id));
    }

    for (let level = 0; level < relaxed.length && selected.filter((row) => row.category_id === category.id).length < 10; level++) {
      const count = 10 - selected.filter((row) => row.category_id === category.id).length;
      const picks = weightedPick(relaxed[level].filter(isCategory), count);
      for (const game of picks) {
        selected.push({ app_id: game.app_id, category_id: category.id, is_new_release: false, fallback_level: level });
        used.add(Number(game.app_id));
      }
    }
  }

  for (const category of categories) {
    const ordered = selected.filter((row) => row.category_id === category.id).sort((a, b) => {
      if (a.is_new_release !== b.is_new_release) return a.is_new_release ? -1 : 1;
      return (games.find((game) => Number(game.app_id) === Number(b.app_id))?.review_count || 0)
        - (games.find((game) => Number(game.app_id) === Number(a.app_id))?.review_count || 0);
    });
    ordered.forEach((row, position) => { row.position = position; });
  }
  return categories.flatMap((category) => selected
    .filter((row) => row.category_id === category.id)
    .sort((a, b) => a.position - b.position));
}
