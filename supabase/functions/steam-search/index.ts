import { cors } from '../_shared/cors.ts';
import { isSteamSearchApp } from '../_shared/recommendation-logic.js';
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const { query } = await req.json();
    if (typeof query !== 'string' || query.trim().length < 2) return Response.json({ items: [] }, { headers: cors });
    // Steam storefront search endpoint. Steam does not publish a stable contract or quota for this endpoint.
    const url = new URL('https://store.steampowered.com/api/storesearch/');
    url.search = new URLSearchParams({ term: query.slice(0, 100), l: 'koreana', cc: 'kr' }).toString();
    const res = await fetch(url, { headers: { 'User-Agent': 'PlayLater/0.1 (Steam storefront search)' } });
    if (!res.ok) throw new Error(`Steam search returned ${res.status}`);
    const data = await res.json();
    const items = (data.items || []).filter(isSteamSearchApp).slice(0, 10).map((x: any) => ({ appid: x.id, name: x.name, image: x.tiny_image }));
    return Response.json({ items }, { headers: cors });
  } catch (e) { return Response.json({ error: e.message }, { status: 502, headers: cors }); }
});
