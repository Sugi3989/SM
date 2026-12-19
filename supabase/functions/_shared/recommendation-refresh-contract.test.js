import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const refreshUrl = new URL('../refresh-recommendations/index.ts', import.meta.url);
const migrationUrl = new URL('../../migrations/006_preserve_recommendation_history.sql', import.meta.url);
const logicUrl = new URL('./recommendation-logic.js', import.meta.url);

test('refresh caps Steam detail/review candidates at 200 and does not collect extra batches', async () => {
  const source = await readFile(refreshUrl, 'utf8');
  const logic = await readFile(logicUrl, 'utf8');
  assert.match(logic, /MAX_RECOMMENDATION_CANDIDATES\s*=\s*200/);
  assert.match(source, /MAX_RECOMMENDATION_CANDIDATES/);
  assert.match(source, /const candidateIds = candidatePool\.ids/);
  assert.match(source, /async function collect\(\)/);
  assert.equal((source.match(/await collect\(\);/g) || []).length, 1);
  assert.doesNotMatch(source, /collect\(50\)|collect\(300\)/);
});

test('discovery samples the full paginated Steam game catalog before detail and review checks', async () => {
  const source = await readFile(refreshUrl, 'utf8');
  const logic = await readFile(logicUrl, 'utf8');
  assert.match(source, /IStoreService\/GetAppList\/v1/);
  assert.match(source, /https:\/\/api\.steampowered\.com\/IStoreService/);
  assert.doesNotMatch(source, /partner\.steam-api\.com\/IStoreService/);
  assert.match(source, /STEAM_WEB_API_KEY/);
  assert.match(source, /max_results:\s*pageSize/);
  assert.match(source, /last_appid:\s*lastAppId/);
  assert.match(source, /include_games:\s*true/);
  assert.match(source, /historyIds\.has\(id\)/);
  assert.match(source, /registeredIds\.has\(id\)/);
  assert.match(source, /reservoir\.add\(id\)/);
  assert.match(logic, /export function createAppIdReservoir/);
  assert.doesNotMatch(source, /storesearch|\.limit\(3000\)/);
});

test('Steam error details are captured without logging the API key', async () => {
  const source = await readFile(refreshUrl, 'utf8');
  assert.match(source, /await response\.text\(\)/);
  assert.match(source, /detail\.split\(apiKey\)\.join\('\[redacted\]'\)/);
});

test('AI quota stops additional analysis but selection remains on fixed reviewed candidates', async () => {
  const source = await readFile(refreshUrl, 'utf8');
  assert.match(source, /if \(!cached && !requestLimitReached && dailyAiRequests < 15\)/);
  assert.match(source, /selectDailyRecommendations\(/);
  assert.match(source, /meetsFixedRecommendationCriteria/);
  assert.doesNotMatch(source, /fallbackPool|genre-only-fallback|fallback_level:\s*5/);
  assert.doesNotMatch(source, /level\s*<=\s*4|meetsLevel\(/);
});

test('refresh consumes aggregated recommendation history before selecting candidates', async () => {
  const source = await readFile(refreshUrl, 'utf8');
  assert.match(source, /db\.rpc\('get_recommendation_stats'\)/);
  assert.match(source, /const historyIds = new Set\(history\.map/);
  assert.match(source, /sampleRandomSteamGameIds\(historyIds,\s*registeredIds/);
  assert.match(source, /history,\s*day,\s*categoryIdsByAppId/);
});

test('atomic database commit serializes calls and rejects any App ID already in history', async () => {
  const sql = await readFile(migrationUrl, 'utf8');
  const lock = sql.indexOf("pg_advisory_xact_lock(hashtext('daily_recommendation_commit'))");
  const guard = sql.indexOf('join public.recommendation_history h');
  const historyInsert = sql.indexOf('insert into public.recommendation_history');
  assert.ok(lock >= 0 && guard > lock && historyInsert > guard);
  assert.match(sql, /Previously recommended games cannot be recommended again/);
  assert.match(sql, /on delete restrict/);
  assert.doesNotMatch(sql, /delete\s+from\s+public\.recommendation_history|truncate\s+.*recommendation_history/i);
  assert.match(sql, /grant execute on function public\.commit_daily_recommendations\(date,jsonb,jsonb\) to service_role/);
  assert.doesNotMatch(sql, /grant .*recommendation_history .*anon|policy .*recommendation_history/i);
});

test('refresh records candidate, category, empty-reason, and AI-limit diagnostics', async () => {
  const source = await readFile(refreshUrl, 'utf8');
  for (const field of ['candidate_ids_considered', 'candidate_limit_reached', 'category_results', 'empty_category_reasons', 'request_limit_reached']) {
    assert.ok(source.includes(`${field}:`), `missing run detail: ${field}`);
  }
});

test('refresh stores per-candidate stages and fixed-criteria rejection reasons without review text', async () => {
  const source = await readFile(refreshUrl, 'utf8');
  for (const field of ['candidate_audit', 'no_safe_category', 'detail_request_failed', 'review_request_failed', 'rejected_by_fixed_criteria', 'fewer_than_1000_reviews', 'positive_rate_below_50_percent', 'not_multiplayer', 'korean_not_supported']) {
    assert.ok(source.includes(field), `missing candidate audit detail: ${field}`);
  }
  assert.match(source, /review_count:\s*game\.review_count/);
  assert.match(source, /positive_percent:\s*game\.positive_percent/);
  assert.match(source, /multiplayer:\s*game\.multiplayer/);
  assert.match(source, /korean_supported:\s*game\.korean_supported/);
});
