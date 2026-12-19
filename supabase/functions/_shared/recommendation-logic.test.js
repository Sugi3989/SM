import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyGameCategory, categoriesForGenres, chooseLeastFilledCategory, createAppIdReservoir, isNewRelease, isSteamSearchApp, limitRecommendationCandidates, meetsFixedRecommendationCriteria, recommendationWeight, releaseDay, selectDailyRecommendations, MAX_RECOMMENDATION_CANDIDATES } from './recommendation-logic.js';

const categories = [{ id: 'rpg', name: 'RPG' }, { id: 'other', name: '기타' }];
const game = (app_id, options = {}) => ({
  app_id,
  name: `Role Playing Game ${app_id}`,
  genres: ['RPG'],
  description: 'A cooperative adventure.',
  steam_categories: ['Online Co-op'],
  release_date: '2020-01-01',
  release_coming_soon: false,
  multiplayer: true,
  review_count: 1500,
  positive_percent: 75,
  korean_supported: true,
  physicality_score: 0.5,
  ...options,
});

test('release dates in the Korean Steam locale retain their calendar date', () => {
  assert.equal(releaseDay('2026년 12월 18일'), '2026-12-18');
  assert.equal(releaseDay('2026-12-18'), '2026-12-18');
});

test('Steam Storefront app search results are accepted for later type verification', () => {
  assert.equal(isSteamSearchApp({ type: 'app' }), true);
  assert.equal(isSteamSearchApp({ type: 'game' }), true);
  assert.equal(isSteamSearchApp({ type: 'bundle' }), false);
});

test('Korean Steam genres map to the matching custom genre category', () => {
  const actionCategory = { id: 'action', name: 'Action' };
  assert.equal(classifyGameCategory({ name: '게임', genres: ['액션'] }, [actionCategory, categories[1]]), 'action');
});

test('multiplayer is mandatory at every relaxation level', () => {
  const rows = selectDailyRecommendations({
    games: [game(1, { multiplayer: false, review_count: 10, positive_percent: 1, korean_supported: false })],
    categories: [categories[0]],
    day: '2026-12-18',
  });
  assert.deepEqual(rows, []);
});

test('review count and positivity are not relaxed when filling missing categories', () => {
  const rows = selectDailyRecommendations({
    games: [game(2, { review_count: 80, positive_percent: 35, korean_supported: false })],
    categories: [categories[0]],
    day: '2026-12-18',
  });
  assert.deepEqual(rows, []);
});

test('all former relaxation tiers remain ineligible under the fixed recommendation criteria', () => {
  const cases = [
    [game(31, { review_count: 700 }), 1],
    [game(32, { review_count: 150, positive_percent: 45 }), 2],
    [game(33, { review_count: 150, positive_percent: 45, korean_supported: false }), 3],
  ];
  for (const [candidate, expectedLevel] of cases) {
    const rows = selectDailyRecommendations({ games: [candidate], categories: [categories[0]], day: '2026-12-18' });
    assert.deepEqual(rows, []);
  }
});

test('only primary-condition releases get new-release priority, capped at ten by review count', () => {
  const releases = Array.from({ length: 12 }, (_, index) => game(index + 10, {
    release_date: 'Dec 18, 2026',
    review_count: 2000 + index,
  }));
  const rows = selectDailyRecommendations({ games: releases, categories: [categories[0]], day: '2026-12-18' });
  assert.equal(rows.length, 10);
  assert.ok(rows.every((row) => row.is_new_release));
  assert.equal(rows[0].app_id, 21);
  assert.equal(rows[9].app_id, 12);
  assert.deepEqual(rows.map((row) => row.position), Array.from({ length: 10 }, (_, i) => i));
});

test('recommendations are globally unique, exclude registered games, and sort by review count', () => {
  const games = Array.from({ length: 14 }, (_, index) => game(index + 1, { review_count: 3000 - index * 100 }));
  const rows = selectDailyRecommendations({
    games,
    categories: [categories[0]],
    registeredIds: [1],
    day: '2026-12-18',
    random: () => 0.25,
  });
  assert.equal(rows.length, 10);
  assert.ok(!rows.some((row) => row.app_id === 1));
  assert.equal(new Set(rows.map((row) => row.app_id)).size, rows.length);
  const reviews = rows.map((row) => games.find((candidate) => candidate.app_id === row.app_id).review_count);
  assert.deepEqual(reviews, [...reviews].sort((a, b) => b - a));
});

test('fills ten recommendations in each category when enough safe candidates exist', () => {
  const twoCategories = [{ id: 'rpg', name: 'RPG' }, { id: 'adventure', name: '어드벤처' }];
  const games = Array.from({ length: 24 }, (_, index) => game(index + 100, {
    genres: [index < 12 ? 'RPG' : 'Adventure'],
    review_count: 1800 - index,
  }));
  const categoryIdsByAppId = new Map(games.map((candidate) => [candidate.app_id,
    [candidate.genres[0] === 'RPG' ? 'rpg' : 'adventure']]));
  const rows = selectDailyRecommendations({ games, categories: twoCategories, categoryIdsByAppId, day: '2026-12-18' });
  assert.equal(rows.filter((row) => row.category_id === 'rpg').length, 10);
  assert.equal(rows.filter((row) => row.category_id === 'adventure').length, 10);
  assert.equal(new Set(rows.map((row) => row.app_id)).size, 20);
});

test('recent and repeated games receive lower weights, with recovery over time', () => {
  const candidate = game(77);
  const today = '2026-12-18';
  const old = '2026-06-01';
  const none = recommendationWeight(candidate, [], Date.parse('2026-12-18T12:00:00+09:00'));
  const recentRepeat = recommendationWeight(candidate, [
    { app_id: 77, recommended_on: today },
    { app_id: 77, recommended_on: today },
  ], Date.parse('2026-12-18T12:00:00+09:00'));
  const oldRepeat = recommendationWeight(candidate, [
    { app_id: 77, recommended_on: old },
    { app_id: 77, recommended_on: old },
  ], Date.parse('2026-12-18T12:00:00+09:00'));
  assert.ok(none > oldRepeat);
  assert.ok(oldRepeat > recentRepeat);
  assert.ok(recommendationWeight(game(78, { physicality_score: 0.1 }), [], Date.parse('2026-12-18T12:00:00+09:00'))
    > recommendationWeight(game(79, { physicality_score: 0.9 }), [], Date.parse('2026-12-18T12:00:00+09:00')));
  const once = recommendationWeight(candidate, [{ app_id: 77, last_recommended_on: old, recommendation_count: 1 }], Date.parse('2026-12-18T12:00:00+09:00'));
  const often = recommendationWeight(candidate, [{ app_id: 77, last_recommended_on: old, recommendation_count: 16 }], Date.parse('2026-12-18T12:00:00+09:00'));
  assert.ok(once > often);
  const repeatedToday = recommendationWeight(candidate, [{ app_id: 77, last_recommended_on: today, recommendation_count: 1 }], Date.parse('2026-12-18T12:00:00+09:00'));
  assert.ok(once > repeatedToday);
});

test('historical and registered IDs are removed before the candidate limit is applied', () => {
  const ids = Array.from({ length: 260 }, (_, index) => index + 1);
  const excluded = [...ids.slice(0, 15), ...ids.slice(30, 45)];
  const pool = limitRecommendationCandidates(ids, excluded, MAX_RECOMMENDATION_CANDIDATES);
  assert.equal(pool.available, 230);
  assert.equal(pool.ids.length, 200);
  assert.ok(pool.ids.every((id) => !excluded.includes(id)));
  assert.equal(pool.ids.at(-1), 230);
});

test('reservoir sampling keeps a random sample of at most 200 IDs while scanning a larger source', () => {
  const reservoir = createAppIdReservoir(200, () => 0);
  for (let id = 1; id <= 50000; id++) reservoir.add(id);
  assert.equal(reservoir.available, 50000);
  assert.equal(reservoir.ids.length, 200);
  assert.equal(reservoir.ids[0], 50000);
});

test('random samples change with the random stream and omit IDs excluded before sampling', () => {
  const history = new Set([1, 2, 3]);
  const registered = new Set([4, 5]);
  const forward = createAppIdReservoir(20, () => 0);
  const still = createAppIdReservoir(20, () => 0.999999);
  for (let id = 1; id <= 100; id++) {
    if (!history.has(id) && !registered.has(id)) { forward.add(id); still.add(id); }
  }
  assert.equal(forward.available, 95);
  assert.ok(forward.ids.every((id) => !history.has(id) && !registered.has(id)));
  assert.ok(still.ids.every((id) => !history.has(id) && !registered.has(id)));
  assert.notDeepEqual(forward.ids, still.ids);
});

test('matching Steam genres include every safe built-in and user category, not an AI-only category', () => {
  const allCategories = [
    { id: 'rpg', name: 'RPG' }, { id: 'survival', name: '생존' },
    { id: 'coop', name: 'Co-op' }, { id: 'other', name: '기타' },
  ];
  assert.deepEqual(categoriesForGenres(['RPG', 'Survival'], ['Online Co-op'], allCategories), ['rpg', 'survival', 'coop']);
  assert.deepEqual(categoriesForGenres([], [], [{ id: 'other', name: '기타' }]), []);
});

test('multi-category candidates are allocated to the least-filled category and historical IDs never return', () => {
  const multiCategoryGames = Array.from({ length: 20 }, (_, index) => game(index + 100));
  const rows = selectDailyRecommendations({
    games: multiCategoryGames,
    categories: [{ id: 'rpg', name: 'RPG' }, { id: 'adventure', name: '어드벤처' }],
    categoryIdsByAppId: new Map(multiCategoryGames.map((candidate) => [candidate.app_id, ['rpg', 'adventure']])),
    history: [{ app_id: 100, last_recommended_on: '2020-01-01' }],
    day: '2026-12-18',
    random: () => 0,
  });
  assert.equal(rows.length, 19);
  assert.ok(!rows.some((row) => row.app_id === 100));
  assert.equal(rows.filter((row) => row.category_id === 'rpg').length, 10);
  assert.equal(rows.filter((row) => row.category_id === 'adventure').length, 9);
  assert.ok(rows.every((row) => row.fallback_level === 0));
});

test('new-release priority respects Steam dates and excludes coming-soon titles', () => {
  assert.equal(isNewRelease(game(1, { release_date: '2026년 12월 18일' }), '2026-12-18'), true);
  assert.equal(isNewRelease(game(2, { release_date: '2026-12-18', release_coming_soon: true }), '2026-12-18'), false);
});
