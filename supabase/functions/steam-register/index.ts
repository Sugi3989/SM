import { cors } from '../_shared/cors.ts';
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const { app_id, owner_name } = await req.json();
    if (!Number.isInteger(app_id) || app_id < 1 || typeof owner_name !== 'string' || !owner_name.trim()) throw new Error('App ID와 등록자 이름을 확인해 주세요.');
    const u = new URL('https://store.steampowered.com/api/appdetails'); u.search = new URLSearchParams({ appids: String(app_id), cc: 'kr', l: 'koreana' }).toString();
    const res = await fetch(u); if (!res.ok) throw new Error(`Steam returned ${res.status}`);
    const raw = await res.json(); const d = raw[String(app_id)]?.data;
    if (!raw[String(app_id)]?.success || !d || d.type !== 'game') throw new Error('Steam에서 실제 게임 정보를 확인할 수 없습니다.');
    const price = d.price_overview || null;
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const rpc = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/rpc/register_steam_game`, { method:'POST', headers:{ apikey:key, Authorization:`Bearer ${key}`, 'Content-Type':'application/json' }, body:JSON.stringify({
      p_app_id: app_id, p_owner_name: owner_name.trim().slice(0,60), p_steam_data:{ name:d.name, header_image:d.header_image, genres:(d.genres||[]).map((g:any)=>g.description), description:d.short_description, release_date:d.release_date?.date || null, release_coming_soon:d.release_date?.coming_soon ?? false, final_price:d.is_free?0:price?Math.round(price.final/100):null, original_price:d.is_free?0:price?Math.round(price.initial/100):null, discount_percent:price?.discount_percent ?? 0, discount_end:null, early_access:!!d.is_early_access||(d.categories||[]).some((c:any)=>/early access|얼리 액세스/i.test(c.description)), korean_supported:/(korean|한국어)/i.test(d.supported_languages||''), supported_languages:d.supported_languages||null, steam_categories:(d.categories||[]).map((c:any)=>c.description), multiplayer:(d.categories||[]).some((c:any)=>/multi[- ]player|co-op|shared\/split screen|cross-platform multiplayer|remote play together|멀티\s*플레이어|협동|PvP|공유\s*\/\s*분할 화면|원격 플레이/i.test(c.description)), steam_url:`https://store.steampowered.com/app/${app_id}/?l=koreana` }
    }) });
    const result = await rpc.json(); if (!rpc.ok) throw new Error(result.message || result.hint || 'Database registration failed');
    return Response.json(result, { headers:cors, status:result.ok?200:409 });
  } catch(e) { return Response.json({ error:e.message }, { headers:cors, status:400 }); }
});
