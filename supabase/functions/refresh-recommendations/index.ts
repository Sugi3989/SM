import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { cors } from '../_shared/cors.ts';
import { analyzeGames, hashAnalysisInput, hashReviewSample, OPENROUTER_MODEL } from '../_shared/game-analysis.ts';
import { assessPhysicality, isSteamSearchApp, releaseDay } from '../_shared/recommendation-logic.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function getJson(url: string, attempts = 3): Promise<any> {
  let last: any;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url, { headers: { 'User-Agent': 'PlayLater/0.2', 'Accept': 'application/json' } });
      if (!response.ok) { const error: any = new Error(`HTTP ${response.status} ${url}`); error.status = response.status; throw error; }
      return await response.json();
    } catch (error) { last = error; if (i < attempts - 1) await sleep(((error as any)?.status === 429 ? 2000 : 500) * 2 ** i); }
  }
  throw last;
}
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  let index = 0; const output: R[] = [];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) { const current = index++; output[current] = await fn(items[current]); }
  }));
  return output;
}
function appId(value: unknown): number | null { const match = String(value || '').match(/(?:store\.steampowered\.com\/app\/)?(\d{2,})/); return match ? Number(match[1]) : null; }
function todayKst(): string { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
const multiplayerPattern = /multi[- ]player|co-op|shared\/split screen|cross-platform multiplayer|remote play together|멀티\s*플레이어|협동|PvP|공유\s*\/\s*분할 화면|원격 플레이/i;

function categoriesForGenres(genres: string[], categories: any[]): string[] {
  const text = genres.join(' ').toLocaleLowerCase();
  const found = categories.filter((category) => {
    const name = String(category.name).toLocaleLowerCase();
    if (name === 'rpg') return /role.?playing|jrpg|action rpg|롤플레잉|역할.?수행/i.test(text);
    if (name === '생존') return /survival|생존/i.test(text);
    if (name === '어드벤처') return /adventure|어드벤처/i.test(text);
    if (name === '전략') return /strategy|tactical|turn.?based|grand strategy|전략|전술/i.test(text);
    if (name === '기타') return !categories.some((c) => String(c.name).toLowerCase() !== '기타' && categoriesForGenres(genres, [c]).length > 0);
    return genres.some((genre) => genre.toLocaleLowerCase() === name || genre.toLocaleLowerCase().includes(name));
  }).map((category) => category.id);
  return found;
}
function meetsLevel(game: any, level: number): boolean {
  if (game.multiplayer !== true) return false;
  if (level === 0) return game.review_count >= 1000 && game.positive_percent !== null && game.positive_percent >= 50 && game.korean_supported === true;
  if (level === 1) return game.review_count >= 500 && game.positive_percent !== null && game.positive_percent >= 50 && game.korean_supported === true;
  if (level === 2) return game.review_count >= 100 && game.positive_percent !== null && game.positive_percent >= 40 && game.korean_supported === true;
  if (level === 3) return game.review_count >= 100 && game.positive_percent !== null && game.positive_percent >= 40;
  return game.review_count > 0 && game.positive_percent !== null && game.positive_percent > 0;
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const expected = Deno.env.get('REFRESH_SECRET');
  if (!expected) return Response.json({ error: 'Refresh secret is not configured' }, { status: 503, headers: cors });
  if (request.headers.get('x-refresh-secret') !== expected) return Response.json({ error: 'Unauthorized' }, { status: 401, headers: cors });
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const { data: run } = await db.from('refresh_runs').insert({ status: 'running' }).select('id').single();
  try {
    const [categoryResult, registeredResult, historyResult] = await Promise.all([
      db.from('recommendation_categories').select('*').order('position'), db.from('registered_games').select('app_id'), db.rpc('get_recommendation_stats'),
    ]);
    const initialError = categoryResult.error || registeredResult.error || historyResult.error;
    if (initialError) throw initialError;
    const categories = categoryResult.data || [];
    const categoryNames = categories.map((category: any) => category.name);
    const day = todayKst();
    const { data: usage } = await db.from('openrouter_daily_usage').select('request_count').eq('usage_day', day).maybeSingle();
    let dailyAiRequests = Number(usage?.request_count || 0);

    // Build a large, genre-only candidate pool. Reviews and eligibility are checked later, one game at a time.
    const searchTerms = ['multiplayer', 'online co-op', 'local co-op', 'survival co-op', 'RPG multiplayer', 'strategy multiplayer', '협동', '멀티플레이'];
    const searchResults = await pool(searchTerms, 2, async (term) => {
      const url = new URL('https://store.steampowered.com/api/storesearch/');
      url.search = new URLSearchParams({ term, l: 'koreana', cc: 'kr' }).toString();
      return await getJson(url.toString());
    });
    const ids = new Set<number>();
    for (const result of searchResults) for (const item of result.items || []) { const id = appId(item.id); if (id && isSteamSearchApp(item)) ids.add(id); }
    const { data: known, error: knownError } = await db.from('game_catalog').select('app_id,genres,ai_input_hash,ai_category_name,ai_genre_tags,ai_summary,ai_review_summary,physical_difficulty,control_difficulty,physicality_score,analysis_version,ai_analyzed_at').limit(3000);
    if (knownError) throw knownError;
    const knownById = new Map((known || []).map((row: any) => [Number(row.app_id), row]));
    for (const row of known || []) ids.add(Number(row.app_id));
    const registeredIds = new Set((registeredResult.data || []).map((row: any) => Number(row.app_id)));
    const shuffledIds = [...ids].filter((id) => !registeredIds.has(id));
    for (let i = shuffledIds.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [shuffledIds[i], shuffledIds[j]] = [shuffledIds[j], shuffledIds[i]]; }

    const candidates: any[] = [];
    let cursor = 0;
    async function collect(count: number) {
      const idsToFetch = shuffledIds.slice(cursor, cursor + count); cursor += idsToFetch.length;
      const fetched = await pool(idsToFetch, 4, async (id) => {
        try {
          const url = new URL('https://store.steampowered.com/api/appdetails');
          url.search = new URLSearchParams({ appids: String(id), cc: 'kr', l: 'koreana' }).toString();
          const body = await getJson(url.toString()); const root = body[String(id)];
          if (!root?.success || root.data?.type !== 'game') return null;
          const source = root.data;
          const genres = (source.genres || []).map((item: any) => item.description);
          const detail = {
            name: source.name, header_image: source.header_image || null, genres: source.genres || [], categories: source.categories || [],
            short_description: String(source.short_description || '').slice(0, 1400), release_date: source.release_date || null,
            price_overview: source.price_overview || null, is_free: !!source.is_free, is_early_access: !!source.is_early_access,
            supported_languages: String(source.supported_languages || ''),
          };
          return { app_id: id, name: detail.name, detail, genres, old: knownById.get(id) || null, categoryIds: categoriesForGenres(genres, categories) };
        } catch (error) { console.warn(`Steam candidate detail failed for ${id}: ${error instanceof Error ? error.message : 'unknown error'}`); return null; }
      });
      candidates.push(...fetched.filter(Boolean));
    }
    await collect(300);
    for (let i = candidates.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [candidates[i], candidates[j]] = [candidates[j], candidates[i]]; }

    const selected: any[] = [];
    const selectedIds = new Set<number>();
    const savedGames = new Map<number, any>();
    const inspected: any[] = [];
    let aiFailedBatches = 0;
    const counts = () => new Map(categories.map((category: any) => [category.id, selected.filter((row) => row.category_id === category.id).length]));
    const isComplete = () => categories.every((category: any) => (counts().get(category.id) || 0) >= 10);
    let requestLimitReached = dailyAiRequests >= 15;
    async function reserveRequest(): Promise<boolean> {
      const { data, error } = await db.rpc('reserve_openrouter_request');
      if (error) throw error;
      dailyAiRequests = Number(data?.request_count ?? dailyAiRequests);
      if (!data?.allowed || dailyAiRequests >= 15) requestLimitReached = true;
      return !!data?.allowed;
    }
    async function hydrate(candidate: any) {
      const reviewUrl = new URL('https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/');
      reviewUrl.searchParams.set('input_json', JSON.stringify({ appid: candidate.app_id, filter: 1, review_type: 0, purchase_type: 1, languages: ['all'], num_per_page: 20, cursor: '*' }));
      const reviewResponse = await getJson(reviewUrl.toString());
      const reviewData = reviewResponse.response || {}; const reviews = reviewData.reviews || [];
      const summary = reviewData.query_summary || {}; const reviewCount = Number(summary.total_reviews || 0);
      const positiveCount = Number(summary.total_positive || 0); const positivePercent = reviewCount ? positiveCount * 100 / reviewCount : null;
      const detail = candidate.detail; const steamCategories = (detail.categories || []).map((item: any) => item.description);
      const description = String(detail.short_description || '').replace(/<[^>]*>/g, ' ').slice(0, 4000);
      const reviewHash = await hashReviewSample(reviews);
      const keywordPhysical = assessPhysicality(reviews); const price = detail.price_overview || null; const isFree = !!detail.is_free;
      const game = {
        app_id: candidate.app_id, name: detail.name, header_image: detail.header_image || null, genres: candidate.genres, description,
        release_date: detail.release_date?.date || null, release_coming_soon: !!detail.release_date?.coming_soon,
        final_price: isFree ? 0 : price ? Math.round(price.final / 100) : null, original_price: isFree ? 0 : price ? Math.round(price.initial / 100) : null,
        discount_percent: price?.discount_percent ?? 0, discount_end: null,
        early_access: !!detail.is_early_access || steamCategories.some((value: string) => /early access|얼리 액세스/i.test(value)),
        korean_supported: /(korean|한국어)/i.test(String(detail.supported_languages || '')),
        steam_url: `https://store.steampowered.com/app/${candidate.app_id}/?l=koreana`, review_count: reviewCount,
        positive_count: positiveCount, positive_percent: positivePercent,
        multiplayer: steamCategories.some((value: string) => multiplayerPattern.test(value)),
        supported_languages: String(detail.supported_languages || ''), steam_categories: steamCategories,
        physicality_score: keywordPhysical.score, analysis_version: `review-keyword-sample-v1:${keywordPhysical.confidence}`,
        review_sample_hash: reviewHash, review_sampled_at: new Date().toISOString(), ai_category_name: null, ai_genre_tags: [],
        ai_summary: null, ai_review_summary: null, physical_difficulty: null, control_difficulty: null, ai_input_hash: null, ai_analyzed_at: null,
        updated_at: new Date().toISOString(), reviews,
      };
      return game;
    }
    async function addRecommendation(game: any, candidate: any, categoryId: string, fallbackLevel: number) {
      if (selectedIds.has(game.app_id)) return;
      const inputHash = await hashAnalysisInput(game, game.review_sample_hash, categoryNames);
      const old = candidate.old;
      const cached = old?.ai_input_hash === inputHash && !!old?.ai_summary && old?.ai_review_summary !== null
        && old?.physical_difficulty != null && old?.control_difficulty != null;
      let analysis: any = cached ? {
        category_name: old.ai_category_name, genre_tags: old.ai_genre_tags, summary: old.ai_summary,
        review_summary: old.ai_review_summary, physical_difficulty: old.physical_difficulty,
        control_difficulty: old.control_difficulty, confidence: String(old.analysis_version || '').split(':').at(-1) || 'low',
      } : null;
      if (!cached) {
        const aiResult = await analyzeGames([game], categoryNames, reserveRequest);
        aiFailedBatches += aiResult.failedBatches;
        if (aiResult.requestLimitReached) requestLimitReached = true;
        analysis = aiResult.results.get(Number(game.app_id)) || null;
      }
      if (analysis) {
        game.ai_category_name = analysis.category_name; game.ai_genre_tags = analysis.genre_tags; game.ai_summary = analysis.summary;
        game.ai_review_summary = analysis.review_summary; game.physical_difficulty = analysis.physical_difficulty;
        game.control_difficulty = analysis.control_difficulty;
        if (analysis.physical_difficulty != null) game.physicality_score = (analysis.physical_difficulty - 1) / 4;
        game.analysis_version = `openrouter:${OPENROUTER_MODEL}:${analysis.confidence}`; game.ai_input_hash = inputHash; game.ai_analyzed_at = new Date().toISOString();
      }
      selected.push({ app_id: game.app_id, category_id: categoryId, is_new_release: fallbackLevel === 0 && releaseDay(game.release_date) === day && !game.release_coming_soon, fallback_level: fallbackLevel });
      selectedIds.add(game.app_id);
      const { reviews, ...catalogRow } = game;
      savedGames.set(game.app_id, catalogRow);
    }
    async function scanCandidates(batch: any[]) {
      // Fetch review summaries in small groups for latency, then evaluate candidates in random order.
      for (let offset = 0; offset < batch.length && !isComplete() && !requestLimitReached; offset += 10) {
        const chunk = batch.slice(offset, offset + 10);
        const hydrated = await pool(chunk, 4, async (candidate) => {
          if (!candidate.categoryIds.some((id: string) => (counts().get(id) || 0) < 10)) return null;
          try { return await hydrate(candidate); } catch (error) {
            console.warn(`Steam review check failed for ${candidate.app_id}: ${error instanceof Error ? error.message : 'unknown error'}`);
            return null;
          }
        });
        for (let index = 0; index < chunk.length; index++) {
          if (isComplete() || requestLimitReached) break;
          const candidate = chunk[index]; const game = hydrated[index];
          const openCategories = candidate.categoryIds.filter((id: string) => (counts().get(id) || 0) < 10);
          if (!game || !openCategories.length) continue;
          inspected.push({ candidate, metrics: {
            multiplayer: game.multiplayer, review_count: game.review_count, positive_percent: game.positive_percent, korean_supported: game.korean_supported,
          } });
          if (meetsLevel(game, 0)) {
            await addRecommendation(game, candidate, openCategories[0], 0);
          }
        }
      }
    }
    await scanCandidates(candidates);
    while (!isComplete() && !requestLimitReached && cursor < shuffledIds.length) {
      const before = candidates.length; await collect(50);
      const newCandidates = candidates.slice(before);
      for (let i = newCandidates.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [newCandidates[i], newCandidates[j]] = [newCandidates[j], newCandidates[i]]; }
      await scanCandidates(newCandidates);
    }

    // Preserve the existing progressively relaxed eligibility rules when the pool is exhausted.
    if (!requestLimitReached && !isComplete()) {
      for (let level = 1; level <= 4 && !isComplete() && !requestLimitReached; level++) {
        for (const { candidate, metrics } of inspected) {
          if (isComplete() || requestLimitReached || selectedIds.has(candidate.app_id) || !meetsLevel(metrics, level)) continue;
          const categoryId = candidate.categoryIds.find((id: string) => (counts().get(id) || 0) < 10);
          if (categoryId) {
            try { await addRecommendation(await hydrate(candidate), candidate, categoryId, level); }
            catch (error) { console.warn(`Steam review recheck failed for ${candidate.app_id}: ${error instanceof Error ? error.message : 'unknown error'}`); }
          }
        }
      }
    }

    // At the 15-request daily ceiling, fill remaining slots from the genre-only pool, without more AI or Steam review calls.
    if (requestLimitReached) {
      const fallbackPool = candidates.filter((candidate) => !selectedIds.has(candidate.app_id));
      for (const category of categories) {
        while ((counts().get(category.id) || 0) < 10) {
          const possible = fallbackPool.filter((candidate) => candidate.categoryIds.includes(category.id) && !selectedIds.has(candidate.app_id));
          if (!possible.length) break;
          const candidate = possible[Math.floor(Math.random() * possible.length)];
          const detail = candidate.detail; const price = detail.price_overview || null; const isFree = !!detail.is_free;
          const steamCategories = (detail.categories || []).map((item: any) => item.description);
          const game = savedGames.get(candidate.app_id) || {
            app_id: candidate.app_id, name: detail.name, header_image: detail.header_image || null, genres: candidate.genres,
            description: String(detail.short_description || '').replace(/<[^>]*>/g, ' ').slice(0, 4000), release_date: detail.release_date?.date || null,
            release_coming_soon: !!detail.release_date?.coming_soon, final_price: isFree ? 0 : price ? Math.round(price.final / 100) : null,
            original_price: isFree ? 0 : price ? Math.round(price.initial / 100) : null, discount_percent: price?.discount_percent ?? 0, discount_end: null,
            early_access: !!detail.is_early_access, korean_supported: /(korean|한국어)/i.test(String(detail.supported_languages || '')),
            steam_url: `https://store.steampowered.com/app/${candidate.app_id}/?l=koreana`, review_count: null, positive_count: null,
            positive_percent: null, multiplayer: steamCategories.some((value: string) => multiplayerPattern.test(value)), supported_languages: String(detail.supported_languages || ''),
            steam_categories: steamCategories, physicality_score: 0.5, analysis_version: 'genre-only-fallback', review_sample_hash: null,
            review_sampled_at: null, ai_category_name: null, ai_genre_tags: [], ai_summary: null, ai_review_summary: null,
            physical_difficulty: null, control_difficulty: null, ai_input_hash: null, ai_analyzed_at: null, updated_at: new Date().toISOString(),
          };
          savedGames.set(game.app_id, game);
          selected.push({ app_id: game.app_id, category_id: category.id, is_new_release: false, fallback_level: 5 });
          selectedIds.add(game.app_id);
        }
      }
    }
    if (!selected.length) throw new Error('No recommendation candidates qualified. Existing recommendations were kept.');
    for (const category of categories) {
      selected.filter((row) => row.category_id === category.id).forEach((row, position) => { row.position = position; });
    }
    const games = [...savedGames.values()].map((game) => { const { reviews, ...catalogRow } = game; return catalogRow; });
    const { data: commit, error: commitError } = await db.rpc('commit_daily_recommendations', { p_day: day, p_rows: selected, p_catalog: games });
    if (commitError || !commit?.ok) throw commitError || new Error(commit?.message || 'Atomic catalog and recommendation update failed');
    await db.from('refresh_runs').update({ status: 'succeeded', finished_at: new Date().toISOString(), details: {
      candidates: candidates.length, inspected: inspected.length, recommendations: selected.length, day,
      ai_analyzed: games.filter((game) => game.ai_analyzed_at).length, ai_failed_batches: aiFailedBatches,
      ai_requests_today: dailyAiRequests, request_limit_reached: requestLimitReached, genre_only_fallbacks: selected.filter((row) => row.fallback_level === 5).length,
    } }).eq('id', run.id);
    return Response.json({ ok: true, candidates: candidates.length, inspected: inspected.length, recommendations: selected.length, ai_requests_today: dailyAiRequests, request_limit_reached: requestLimitReached, day }, { headers: cors });
  } catch (error) {
    await db.from('refresh_runs').update({ status: 'failed', finished_at: new Date().toISOString(), error: String((error as any)?.message || error) }).eq('id', run?.id);
    return Response.json({ ok: false, error: String((error as any)?.message || error) }, { status: 500, headers: cors });
  }
});
