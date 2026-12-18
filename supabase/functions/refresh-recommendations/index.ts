import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { cors } from '../_shared/cors.ts';
import {
  analyzeGames,
  hashAnalysisInput,
  hashReviewSample,
  OPENROUTER_MODEL,
} from '../_shared/game-analysis.ts';
import { assessPhysicality, isSteamSearchApp, selectDailyRecommendations } from '../_shared/recommendation-logic.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url: string, attempts = 3): Promise<any> {
  let last: any;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url, { headers: { 'User-Agent': 'PlayLater/0.2', 'Accept': 'application/json' } });
      if (!response.ok) {
        const error: any = new Error(`HTTP ${response.status} ${url}`);
        error.status = response.status;
        throw error;
      }
      return await response.json();
    } catch (error) {
      last = error;
      if (i < attempts - 1) await sleep(((error as any)?.status === 429 ? 2000 : 500) * 2 ** i);
    }
  }
  throw last;
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  let index = 0;
  const output: R[] = [];
  await Promise.all(Array.from({ length: limit }, async () => {
    while (index < items.length) {
      const current = index++;
      output[current] = await fn(items[current]);
    }
  }));
  return output;
}

function appId(value: unknown): number | null {
  const match = String(value || '').match(/(?:store\.steampowered\.com\/app\/)?(\d{2,})/);
  return match ? Number(match[1]) : null;
}

function todayKst(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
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
      db.from('recommendation_categories').select('*').order('position'),
      db.from('registered_games').select('app_id'),
      db.rpc('get_recommendation_stats'),
    ]);
    const initialError = categoryResult.error || registeredResult.error || historyResult.error;
    if (initialError) throw initialError;
    const categories = categoryResult.data || [];
    const categoryNames = categories.map((category: any) => category.name);

    // Steam storefront search suggestions provide a limited best-effort candidate sample.
    const searchTerms = ['multiplayer', 'online co-op', 'local co-op', 'survival co-op', 'RPG multiplayer', 'strategy multiplayer', '협동', '멀티플레이'];
    const searchResults = await pool(searchTerms, 2, async (term) => {
      const url = new URL('https://store.steampowered.com/api/storesearch/');
      url.search = new URLSearchParams({ term, l: 'koreana', cc: 'kr' }).toString();
      return await getJson(url.toString());
    });
    const ids = new Set<number>();
    for (const result of searchResults) {
      for (const item of result.items || []) {
        const id = appId(item.id);
        if (id && isSteamSearchApp(item)) ids.add(id);
      }
    }

    const { data: known, error: knownError } = await db.from('game_catalog')
      .select('*')
      .limit(3000);
    if (knownError) throw knownError;
    const cached = new Map((known || []).map((row: any) => [Number(row.app_id), row]));
    for (const row of known || []) ids.add(Number(row.app_id));
    const registeredIds = new Set((registeredResult.data || []).map((row: any) => Number(row.app_id)));
    for (const id of registeredIds) ids.delete(id);
    if (ids.size === 0) throw new Error('Steam search returned no candidates.');

    const candidateIds = [...ids].filter((id) => !cached.has(id));
    for (let i = candidateIds.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidateIds[i], candidateIds[j]] = [candidateIds[j], candidateIds[i]];
    }
    candidateIds.length = Math.min(candidateIds.length, 60);

    // Previously catalogued games already have the Steam eligibility fields needed
    // for selection. Reuse the full cache instead of randomly dropping it at 60.
    const cachedGames = (known || []).filter((row: any) => !registeredIds.has(Number(row.app_id)));

    const candidates = await pool(candidateIds, 4, async (id) => {
      const detailsUrl = new URL('https://store.steampowered.com/api/appdetails');
      detailsUrl.search = new URLSearchParams({ appids: String(id), cc: 'kr', l: 'koreana' }).toString();
      const detailResponse = await getJson(detailsUrl.toString());
      const root = detailResponse[String(id)];
      if (!root?.success || root.data?.type !== 'game') return null;
      const detail = root.data;

      const reviewUrl = new URL('https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/');
      reviewUrl.searchParams.set('input_json', JSON.stringify({ appid: id, filter: 1, review_type: 0, purchase_type: 1, languages: ['all'], num_per_page: 20, cursor: '*' }));
      const reviewResponse = await getJson(reviewUrl.toString());
      const reviewData = reviewResponse.response || {};
      const reviews = reviewData.reviews || [];
      const reviewHash = await hashReviewSample(reviews);
      const old: any = cached.get(id);
      const genres = (detail.genres || []).map((item: any) => item.description);
      const steamCategories = (detail.categories || []).map((item: any) => item.description);
      const description = String(detail.short_description || '').replace(/<[^>]*>/g, ' ').slice(0, 4000);
      const shell = { app_id: id, name: detail.name, genres, description, steam_categories: steamCategories };
      const inputHash = await hashAnalysisInput(shell, reviewHash, categoryNames);
      const aiCached = old?.ai_input_hash === inputHash && !!old?.ai_summary && old?.ai_review_summary !== null
        && old?.physical_difficulty != null && old?.control_difficulty != null;
      const keywordPhysical = assessPhysicality(reviews);
      const cachedPhysical = aiCached && old?.physicality_score != null;
      const physicalityScore = cachedPhysical ? Number(old.physicality_score) : keywordPhysical.score;
      const summary = reviewData.query_summary || {};
      const reviewCount = Number(summary.total_reviews || 0);
      const positiveCount = Number(summary.total_positive || 0);
      const positivePercent = reviewCount ? positiveCount * 100 / reviewCount : null;
      const categoriesFromSteam = steamCategories;
      const multiplayer = categoriesFromSteam.some((value: string) => /multi[- ]player|co-op|shared\/split screen|cross-platform multiplayer|remote play together|멀티\s*플레이어|협동|PvP|공유\s*\/\s*분할 화면|원격 플레이/i.test(value));
      const koreanSupported = /(korean|한국어)/i.test(String(detail.supported_languages || ''));
      const price = detail.price_overview || null;
      const isFree = !!detail.is_free;

      return {
        app_id: id,
        name: detail.name,
        header_image: detail.header_image || null,
        genres,
        description,
        release_date: detail.release_date?.date || null,
        release_coming_soon: !!detail.release_date?.coming_soon,
        final_price: isFree ? 0 : price ? Math.round(price.final / 100) : null,
        original_price: isFree ? 0 : price ? Math.round(price.initial / 100) : null,
        discount_percent: price?.discount_percent ?? 0,
        discount_end: null,
        early_access: !!detail.is_early_access || categoriesFromSteam.some((value: string) => /early access|얼리 액세스/i.test(value)),
        korean_supported: koreanSupported,
        steam_url: `https://store.steampowered.com/app/${id}/?l=koreana`,
        review_count: reviewCount,
        positive_count: positiveCount,
        positive_percent: positivePercent,
        multiplayer,
        supported_languages: String(detail.supported_languages || ''),
        steam_categories: steamCategories,
        physicality_score: physicalityScore,
        analysis_version: aiCached ? old.analysis_version : `review-keyword-sample-v1:${keywordPhysical.confidence}`,
        review_sample_hash: reviewHash,
        review_sampled_at: reviewHash === old?.review_sample_hash ? old?.review_sampled_at : new Date().toISOString(),
        ai_category_name: aiCached ? old.ai_category_name : null,
        ai_genre_tags: aiCached ? old.ai_genre_tags : [],
        ai_summary: aiCached ? old.ai_summary : null,
        ai_review_summary: aiCached ? old.ai_review_summary : null,
        physical_difficulty: aiCached ? old.physical_difficulty : null,
        control_difficulty: aiCached ? old.control_difficulty : null,
        ai_input_hash: aiCached ? old.ai_input_hash : null,
        ai_analyzed_at: aiCached ? old.ai_analyzed_at : null,
        _input_hash: inputHash,
        _needs_ai: !aiCached,
        reviews,
      };
    });

    const newGames = candidates.filter(Boolean) as any[];
    const games = [...cachedGames, ...newGames];
    if (!games.length) throw new Error('No cached or valid Steam game candidates were available.');

    const pending = newGames.filter((game) => game._needs_ai);
    const aiResult = await analyzeGames(pending, categoryNames);
    const categorySet = new Set(categoryNames.map((name: string) => name.toLocaleLowerCase()));
    const aiAnalyzedAt = new Date().toISOString();
    for (const game of games) {
      const analysis = aiResult.results.get(Number(game.app_id));
      if (analysis) {
        game.ai_category_name = categorySet.has(String(analysis.category_name || '').toLocaleLowerCase()) ? analysis.category_name : null;
        game.ai_genre_tags = analysis.genre_tags;
        game.ai_summary = analysis.summary;
        game.ai_review_summary = analysis.review_summary;
        game.physical_difficulty = analysis.physical_difficulty;
        game.control_difficulty = analysis.control_difficulty;
        game.physicality_score = analysis.physical_difficulty == null ? game.physicality_score : (analysis.physical_difficulty - 1) / 4;
        game.analysis_version = `openrouter:${OPENROUTER_MODEL}:${analysis.confidence}`;
        game.ai_input_hash = game._input_hash;
        game.ai_analyzed_at = aiAnalyzedAt;
      }
      delete game._input_hash;
      delete game._needs_ai;
      delete game.reviews;
      game.updated_at = aiAnalyzedAt;
    }

    const day = todayKst();
    const selected = selectDailyRecommendations({ games, categories, registeredIds: [...registeredIds], history: historyResult.data || [], day });
    if (!selected.length) throw new Error('No multiplayer recommendations qualified. Existing recommendations were kept.');

    const { data: commit, error: commitError } = await db.rpc('commit_daily_recommendations', {
      p_day: day,
      p_rows: selected,
      p_catalog: newGames,
    });
    if (commitError || !commit?.ok) throw commitError || new Error(commit?.message || 'Atomic catalog and recommendation update failed');
    await db.from('refresh_runs').update({ status: 'succeeded', finished_at: new Date().toISOString(), details: {
      candidates: games.length,
      recommendations: selected.length,
      day,
      ai_analyzed: aiResult.results.size,
      ai_failed_batches: aiResult.failedBatches,
    } }).eq('id', run.id);
    return Response.json({ ok: true, candidates: games.length, recommendations: selected.length, ai_analyzed: aiResult.results.size, ai_failed_batches: aiResult.failedBatches, day }, { headers: cors });
  } catch (error) {
    await db.from('refresh_runs').update({ status: 'failed', finished_at: new Date().toISOString(), error: String((error as any)?.message || error) }).eq('id', run?.id);
    return Response.json({ ok: false, error: String((error as any)?.message || error) }, { status: 500, headers: cors });
  }
});
