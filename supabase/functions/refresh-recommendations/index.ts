import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { cors } from '../_shared/cors.ts';
import { analyzeGames, hashAnalysisInput, hashReviewSample, OPENROUTER_MODEL } from '../_shared/game-analysis.ts';
import { assessPhysicality, categoriesForGenres, isNewRelease, isSteamSearchApp, limitRecommendationCandidates, meetsFixedRecommendationCriteria, MAX_RECOMMENDATION_CANDIDATES, selectDailyRecommendations } from '../_shared/recommendation-logic.js';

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

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const expected = Deno.env.get('REFRESH_SECRET');
  if (!expected) return Response.json({ error: 'Refresh secret is not configured' }, { status: 503, headers: cors });
  if (request.headers.get('x-refresh-secret') !== expected) return Response.json({ error: 'Unauthorized' }, { status: 401, headers: cors });
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const { data: run } = await db.from('refresh_runs').insert({ status: 'running' }).select('id').single();
  let runDetails: Record<string, unknown> = {};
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

    const history = historyResult.data || [];
    const historyIds = new Set(history.map((row: any) => Number(row.app_id)));

    // Candidate App IDs are excluded by history before any Steam details or reviews are requested.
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
    const discoveredIds = [...ids];
    const availableIds = discoveredIds.filter((id) => !registeredIds.has(id) && !historyIds.has(id));
    for (let i = availableIds.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [availableIds[i], availableIds[j]] = [availableIds[j], availableIds[i]]; }
    const candidatePool = limitRecommendationCandidates(availableIds, [], MAX_RECOMMENDATION_CANDIDATES);
    const candidateIds = candidatePool.ids;

    const candidates: any[] = [];
    async function collect() {
      const idsToFetch = candidateIds;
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
          const steamCategories = (detail.categories || []).map((item: any) => item.description);
          return { app_id: id, name: detail.name, detail, genres, old: knownById.get(id) || null, categoryIds: categoriesForGenres(genres, steamCategories, categories) };
        } catch (error) { console.warn(`Steam candidate detail failed for ${id}: ${error instanceof Error ? error.message : 'unknown error'}`); return null; }
      });
      candidates.push(...fetched.filter(Boolean));
    }
    await collect();
    for (let i = candidates.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [candidates[i], candidates[j]] = [candidates[j], candidates[i]]; }

    const selected: any[] = [];
    const selectedIds = new Set<number>();
    const savedGames = new Map<number, any>();
    const inspected: any[] = [];
    const reviewedGames = new Map<number, any>();
    const qualifiedCategoryCounts = new Map<string, number>();
    const categoryCandidateCounts = new Map(categories.map((category: any) => [category.id, candidates.filter((candidate) => candidate.categoryIds.includes(category.id)).length]));
    let aiFailedBatches = 0;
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
      if (!cached && !requestLimitReached && dailyAiRequests < 15) {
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
      selected.push({ app_id: game.app_id, category_id: categoryId, is_new_release: isNewRelease(game, day), fallback_level: 0 });
      selectedIds.add(game.app_id);
      const { reviews, ...catalogRow } = game;
      savedGames.set(game.app_id, catalogRow);
    }
    async function scanCandidates(batch: any[]) {
      for (const candidate of batch) {
        if (!candidate.categoryIds.length) continue;
        let game: any;
        try { game = await hydrate(candidate); } catch (error) {
          console.warn(`Steam review check failed for ${candidate.app_id}: ${error instanceof Error ? error.message : 'unknown error'}`);
          continue;
        }
        reviewedGames.set(game.app_id, game);
        inspected.push({ candidate, metrics: game });
        if (meetsFixedRecommendationCriteria(game)) {
          for (const id of candidate.categoryIds) qualifiedCategoryCounts.set(id, (qualifiedCategoryCounts.get(id) || 0) + 1);
        }
      }
    }
    await scanCandidates(candidates);
    const candidateById = new Map(candidates.map((candidate) => [candidate.app_id, candidate]));
    const selectedRows = selectDailyRecommendations({
      games: inspected.map(({ metrics }) => metrics), categories,
      registeredIds: [...registeredIds, ...historyIds], history,
      day, categoryIdsByAppId: new Map(candidates.map((candidate) => [candidate.app_id, candidate.categoryIds])),
    });
    for (const row of selectedRows) {
      const candidate = candidateById.get(Number(row.app_id));
      const game = reviewedGames.get(Number(row.app_id));
      if (candidate && game) await addRecommendation(game, candidate, row.category_id, row.fallback_level);
    }
    for (const category of categories) {
      selected.filter((row) => row.category_id === category.id).forEach((row, position) => { row.position = position; });
    }
    const games = [...savedGames.values()].map((game) => { const { reviews, ...catalogRow } = game; return catalogRow; });
    const categoryResults = categories.map((category: any) => ({
      category_id: category.id, category_name: category.name, candidate_count: categoryCandidateCounts.get(category.id) || 0,
      qualified_count: qualifiedCategoryCounts.get(category.id) || 0, recommendation_count: selected.filter((row) => row.category_id === category.id).length,
    }));
    const historicallyExcludedCount = discoveredIds.filter((id) => historyIds.has(id)).length;
    const registeredExcludedCount = discoveredIds.filter((id) => registeredIds.has(id)).length;
    const emptyCategoryReasons = Object.fromEntries(categoryResults.filter((row: any) => row.recommendation_count === 0).map((row: any) => [row.category_name,
      row.candidate_count === 0 ? (candidates.length > 0 ? 'no_safely_categorized_candidates'
        : discoveredIds.length === 0 ? 'no_candidates_discovered'
          : candidateIds.length === 0 && historicallyExcludedCount === discoveredIds.length ? 'all_candidates_previously_recommended'
            : candidateIds.length === 0 && availableIds.length === 0 ? 'all_candidates_registered_or_historically_excluded'
              : 'no_safely_categorized_candidates')
        : row.qualified_count === 0 ? 'no_candidates_met_fixed_recommendation_criteria' : 'qualified_candidates_allocated_to_full_or_better_filled_categories']));
    runDetails = {
      day, discovered_app_ids: discoveredIds.length, historically_excluded: historicallyExcludedCount,
      registered_excluded: registeredExcludedCount, candidate_ids_available: candidatePool.available,
      candidate_ids_considered: candidateIds.length, candidate_limit: MAX_RECOMMENDATION_CANDIDATES,
      candidate_limit_reached: candidatePool.available > MAX_RECOMMENDATION_CANDIDATES, candidates: candidates.length,
      candidate_source_exhausted: candidatePool.available <= MAX_RECOMMENDATION_CANDIDATES,
      candidate_source_status: candidatePool.available === 0 ? 'no_new_candidates_after_exclusions'
        : candidatePool.available > MAX_RECOMMENDATION_CANDIDATES ? 'limited_to_200_candidates' : 'all_available_candidates_included',
      inspected: inspected.length, strict_qualified: new Set(inspected.filter(({ metrics }) => meetsFixedRecommendationCriteria(metrics)).map(({ candidate }) => candidate.app_id)).size,
      recommendations: selected.length, category_results: categoryResults, empty_category_reasons: emptyCategoryReasons,
      ai_requests_today: dailyAiRequests, request_limit_reached: requestLimitReached,
      ai_analyzed: games.filter((game) => game.ai_analyzed_at).length, ai_failed_batches: aiFailedBatches,
      criteria_relaxed: false, genre_only_fallbacks: 0,
    };
    const { data: commit, error: commitError } = await db.rpc('commit_daily_recommendations', { p_day: day, p_rows: selected, p_catalog: games });
    if (commitError || !commit?.ok) throw commitError || new Error(commit?.message || 'Atomic catalog and recommendation update failed');
    await db.from('refresh_runs').update({ status: 'succeeded', finished_at: new Date().toISOString(), details: runDetails }).eq('id', run.id);
    return Response.json({ ok: true, candidates: candidates.length, inspected: inspected.length, recommendations: selected.length, ai_requests_today: dailyAiRequests, request_limit_reached: requestLimitReached, day }, { headers: cors });
  } catch (error) {
    await db.from('refresh_runs').update({ status: 'failed', finished_at: new Date().toISOString(), error: String((error as any)?.message || error), details: runDetails }).eq('id', run?.id);
    return Response.json({ ok: false, error: String((error as any)?.message || error) }, { status: 500, headers: cors });
  }
});
