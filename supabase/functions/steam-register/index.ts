import { cors } from '../_shared/cors.ts';
import {
  analyzeGames,
  fetchSteamReviewSample,
  hashAnalysisInput,
  hashReviewSample,
  OPENROUTER_MODEL,
} from '../_shared/game-analysis.ts';
import { assessPhysicality } from '../_shared/recommendation-logic.js';

const multiplayerPattern = /multi[- ]player|co-op|shared\/split screen|cross-platform multiplayer|remote play together|멀티\s*플레이어|협동|PvP|공유\s*\/\s*분할 화면|원격 플레이/i;

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const { app_id, owner_name } = await request.json();
    if (!Number.isInteger(app_id) || app_id < 1 || typeof owner_name !== 'string' || !owner_name.trim()) {
      throw new Error('App ID와 등록자 이름을 확인해 주세요.');
    }
    const detailUrl = new URL('https://store.steampowered.com/api/appdetails');
    detailUrl.search = new URLSearchParams({ appids: String(app_id), cc: 'kr', l: 'koreana' }).toString();
    const detailResponse = await fetch(detailUrl);
    if (!detailResponse.ok) throw new Error(`Steam returned ${detailResponse.status}`);
    const detailBody = await detailResponse.json();
    const detail = detailBody[String(app_id)]?.data;
    if (!detailBody[String(app_id)]?.success || !detail || detail.type !== 'game') throw new Error('Steam에서 실제 게임 정보를 확인할 수 없습니다.');

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const dbHeaders = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
    const [reviewResult, categoryResult] = await Promise.all([
      fetchSteamReviewSample(app_id).catch((error) => {
        console.warn(`Steam review sample unavailable for ${app_id}: ${error instanceof Error ? error.message : 'unknown error'}`);
        return { reviews: [], summary: {} };
      }),
      fetch(`${supabaseUrl}/rest/v1/recommendation_categories?select=name&order=position`, { headers: dbHeaders })
        .then(async (response) => response.ok ? await response.json() : [])
        .catch(() => []),
    ]);

    const genres = (detail.genres || []).map((genre: any) => genre.description);
    const steamCategories = (detail.categories || []).map((category: any) => category.description);
    const description = String(detail.short_description || '').replace(/<[^>]*>/g, ' ').slice(0, 4000);
    const summary = reviewResult.summary || {};
    const reviewCount = Number(summary.total_reviews || 0);
    const positiveCount = Number(summary.total_positive || 0);
    const positivePercent = reviewCount ? positiveCount * 100 / reviewCount : null;
    const reviewHash = await hashReviewSample(reviewResult.reviews);
    const shell = { app_id, name: detail.name, genres, description, steam_categories: steamCategories };
    const categoryNames = (Array.isArray(categoryResult) ? categoryResult : []).map((category: any) => String(category.name));
    const inputHash = await hashAnalysisInput(shell, reviewHash, categoryNames);
    let analysis: any = null;
    const aiResult = await analyzeGames([{
      ...shell,
      reviews: reviewResult.reviews,
      review_count: reviewCount,
      positive_percent: positivePercent,
    }], categoryNames, async () => {
      const response = await fetch(`${supabaseUrl}/rest/v1/rpc/reserve_openrouter_request`, {
        method: 'POST', headers: { ...dbHeaders, 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!response.ok) throw new Error('Could not reserve the daily OpenRouter request allowance.');
      const result = await response.json();
      return !!result?.allowed;
    });
    analysis = aiResult.results.get(app_id) || null;
    const physicalFallback = assessPhysicality(reviewResult.reviews);
    const price = detail.price_overview || null;
    const analyzedAt = analysis ? new Date().toISOString() : null;
    const steamData = {
      name: detail.name,
      header_image: detail.header_image,
      genres,
      description,
      release_date: detail.release_date?.date || null,
      release_coming_soon: detail.release_date?.coming_soon ?? false,
      final_price: detail.is_free ? 0 : price ? Math.round(price.final / 100) : null,
      original_price: detail.is_free ? 0 : price ? Math.round(price.initial / 100) : null,
      discount_percent: price?.discount_percent ?? 0,
      discount_end: null,
      early_access: !!detail.is_early_access || steamCategories.some((value: string) => /early access|얼리 액세스/i.test(value)),
      korean_supported: /(korean|한국어)/i.test(detail.supported_languages || ''),
      supported_languages: detail.supported_languages || null,
      steam_categories: steamCategories,
      multiplayer: steamCategories.some((value: string) => multiplayerPattern.test(value)),
      steam_url: `https://store.steampowered.com/app/${app_id}/?l=koreana`,
      review_count: reviewCount,
      positive_count: positiveCount,
      positive_percent: positivePercent,
      physicality_score: analysis?.physical_difficulty != null ? (analysis.physical_difficulty - 1) / 4 : physicalFallback.score,
      analysis_version: analysis ? `openrouter:${OPENROUTER_MODEL}:${analysis.confidence}` : `review-keyword-sample-v1:${physicalFallback.confidence}`,
      review_sample_hash: reviewHash,
      review_sampled_at: new Date().toISOString(),
      ai_category_name: analysis?.category_name || null,
      ai_genre_tags: analysis?.genre_tags || [],
      ai_summary: analysis?.summary || null,
      ai_review_summary: analysis?.review_summary || null,
      physical_difficulty: analysis?.physical_difficulty ?? null,
      control_difficulty: analysis?.control_difficulty ?? null,
      ai_input_hash: analysis ? inputHash : null,
      ai_analyzed_at: analyzedAt,
    };

    const rpc = await fetch(`${supabaseUrl}/rest/v1/rpc/register_steam_game`, {
      method: 'POST',
      headers: { ...dbHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        p_app_id: app_id,
        p_owner_name: owner_name.trim().slice(0, 60),
        p_steam_data: steamData,
      }),
    });
    const result = await rpc.json();
    if (!rpc.ok) throw new Error(result.message || result.hint || 'Database registration failed');
    return Response.json({ ...result, analysis_available: !!analysis }, { headers: cors, status: result.ok ? 200 : 409 });
  } catch (error) {
    return Response.json({ error: (error as any)?.message || '게임 등록에 실패했습니다.' }, { headers: cors, status: 400 });
  }
});
