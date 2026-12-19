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

const GENRE_RULES = [
  [/role.?playing|jrpg|action rpg|롤플레잉|역할.?수행|\brpg\b/i, 'RPG'],
  [/survival|생존/i, '생존'],
  [/adventure|어드벤처/i, '어드벤처'],
  [/strategy|tactical|turn.?based|grand strategy|전략|전술/i, '전략'],
];
const CATEGORY_ALIASES = {
  Action: ['액션'], Adventure: ['어드벤처'], Casual: ['캐주얼'], Indie: ['인디'],
  'Massively Multiplayer': ['대규모 멀티플레이어'], Racing: ['레이싱'], RPG: ['롤플레잉'],
  Simulation: ['시뮬레이션'], Sports: ['스포츠'], Strategy: ['전략'], Survival: ['생존'],
};
const GENERIC_GENRES = new Set(['action', 'casual', 'indie', 'free to play', '액션', '캐주얼', '인디']);

export const MAX_RECOMMENDATION_CANDIDATES = 200;

export function categoriesForGenres(genres = [], steamCategories = [], categories = []) {
  const signals = [...genres, ...steamCategories].map((value) => String(value || '').trim()).filter(Boolean);
  const text = signals.join(' ').toLocaleLowerCase();
  const matched = new Set();
  for (const [pattern, name] of GENRE_RULES) {
    if (pattern.test(text)) {
      const category = categories.find((item) => String(item.name).toLocaleLowerCase() === name.toLocaleLowerCase());
      if (category) matched.add(category.id);
    }
  }
  for (const category of categories) {
    if (['기타', 'rpg', '생존', '어드벤처', '전략'].includes(String(category.name).toLocaleLowerCase())) continue;
    const name = String(category.name).trim().toLocaleLowerCase();
    const aliases = CATEGORY_ALIASES[category.name] || [];
    if (name && signals.some((signal) => [name, ...aliases.map((alias) => alias.toLocaleLowerCase())]
      .some((term) => signal.toLocaleLowerCase() === term || signal.toLocaleLowerCase().includes(term)))) matched.add(category.id);
  }
  if (!matched.size && genres.some((genre) => !GENERIC_GENRES.has(String(genre).trim().toLocaleLowerCase()))) {
    const other = categories.find((item) => String(item.name).toLocaleLowerCase() === '기타');
    if (other) matched.add(other.id);
  }
  return categories.filter((category) => matched.has(category.id)).map((category) => category.id);
}

export function limitRecommendationCandidates(ids, excludedIds = [], limit = MAX_RECOMMENDATION_CANDIDATES) {
  const excluded = new Set([...excludedIds].map(Number));
  const unique = [...new Set(ids.map(Number))].filter((id) => Number.isFinite(id) && !excluded.has(id));
  return { ids: unique.slice(0, limit), available: unique.length, excluded: ids.length - unique.length };
}

export function createAppIdReservoir(limit = MAX_RECOMMENDATION_CANDIDATES, random = Math.random) {
  const ids = [];
  let available = 0;
  return {
    add(value) {
      const id = Number(value);
      if (!Number.isSafeInteger(id) || id <= 0) return;
      available++;
      if (ids.length < limit) ids.push(id);
      else {
        const replacement = Math.floor(random() * available);
        if (replacement < limit) ids[replacement] = id;
      }
    },
    get ids() { return ids.slice(); },
    get available() { return available; },
  };
}

export function chooseLeastFilledCategory(categoryIds, counts, categoryOrder = []) {
  const order = new Map(categoryOrder.map((id, index) => [id, index]));
  return [...categoryIds].sort((a, b) => (counts.get(a) || 0) - (counts.get(b) || 0)
    || (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER))[0] ?? null;
}

export function meetsFixedRecommendationCriteria(game) {
  return game.multiplayer === true && game.review_count >= 1000
    && game.positive_percent !== null && game.positive_percent >= 50 && game.korean_supported === true;
}

export function isNewRelease(game, day) {
  return releaseDay(game.release_date) === day && !game.release_coming_soon;
}

export function classifyGameCategory(game, categories) {
  return categoriesForGenres(game.genres || [], game.steam_categories || [], categories)[0]
    ?? categories.find((item) => String(item.name).toLocaleLowerCase() === '기타')?.id
    ?? null;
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
  const uncertain = String(game.analysis_version || '').endsWith(':low');
  const physicalFactor = uncertain ? 1 : 1.05 - 0.55 * (game.physicality_score ?? 0.5);
  return Math.max(0.02, recencyFactor * countFactor * physicalFactor);
}

export function selectDailyRecommendations({ games, categories, registeredIds = [], history = [], day, random = Math.random, categoryIdsByAppId = new Map() }) {
  const excluded = new Set([...registeredIds, ...history.map((entry) => entry.app_id)].map(Number));
  const counts = new Map(categories.map((category) => [category.id, 0]));
  const candidates = games.filter((game) => meetsFixedRecommendationCriteria(game) && !excluded.has(Number(game.app_id)))
    .sort((a, b) => Number(b.review_count) - Number(a.review_count)
      || recommendationWeight(b, history) - recommendationWeight(a, history));
  // Randomize equal review-count ties while retaining review-count priority.
  for (let i = candidates.length - 1; i > 0; i--) {
    if (candidates[i].review_count === candidates[i - 1].review_count && random() < 0.5) [candidates[i], candidates[i - 1]] = [candidates[i - 1], candidates[i]];
  }
  const selected = [];
  for (const game of candidates) {
    const matches = categoryIdsByAppId.get(Number(game.app_id)) ?? [classifyGameCategory(game, categories)].filter(Boolean);
    const categoryId = chooseLeastFilledCategory(matches.filter((id) => (counts.get(id) || 0) < 10), counts, categories.map((category) => category.id));
    if (!categoryId) continue;
    selected.push({ app_id: game.app_id, category_id: categoryId, is_new_release: isNewRelease(game, day), fallback_level: 0, position: counts.get(categoryId) || 0 });
    counts.set(categoryId, (counts.get(categoryId) || 0) + 1);
    excluded.add(Number(game.app_id));
  }
  return selected;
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
