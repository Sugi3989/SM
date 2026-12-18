import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { cors } from '../_shared/cors.ts';
import { assessPhysicality, isSteamSearchApp, selectDailyRecommendations } from '../_shared/recommendation-logic.js';

const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function getJson(url:string, attempts=3):Promise<any>{
  let last:any;
  for(let i=0;i<attempts;i++){
    try { const r=await fetch(url,{headers:{'User-Agent':'PlayLater/0.1','Accept':'application/json'}}); if(!r.ok){const error=new Error(`HTTP ${r.status} ${url}`);(error as any).status=r.status;throw error;} return await r.json(); }
    catch(e){ last=e; if(i<attempts-1){const base=(e as any)?.status===429?2000:500;await sleep(base*2**i);} }
  }
  throw last;
}
async function pool<T,R>(items:T[],limit:number,fn:(x:T)=>Promise<R>):Promise<R[]>{let i=0;const out:R[]=[];await Promise.all(Array.from({length:limit},async()=>{while(i<items.length){const n=i++;out[n]=await fn(items[n]);}}));return out;}
function appId(value:any){const m=String(value||'').match(/(?:store\.steampowered\.com\/app\/)?(\d{2,})/);return m?Number(m[1]):null;}
function todayKst(){return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}
async function sampleHash(reviews:any[]){const bytes=new TextEncoder().encode(reviews.map(x=>String(x.review||'').trim()).join('\n---\n'));const digest=await crypto.subtle.digest('SHA-256',bytes);return [...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('');}

Deno.serve(async(req)=>{
 if(req.method==='OPTIONS')return new Response('ok',{headers:cors});
 const expected=Deno.env.get('REFRESH_SECRET'); const supplied=req.headers.get('x-refresh-secret');
 if(!expected)return Response.json({error:'Refresh secret is not configured'},{status:503,headers:cors});
 if(supplied!==expected)return Response.json({error:'Unauthorized'},{status:401,headers:cors});
 const db=createClient(Deno.env.get('SUPABASE_URL')!,Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
 const {data:run}=await db.from('refresh_runs').insert({status:'running'}).select('id').single();
 try{
   const [{data:cats,error:catErr},{data:registered,error:regErr},{data:history,error:histErr}]=await Promise.all([
     db.from('recommendation_categories').select('*').order('position'),db.from('registered_games').select('app_id'),db.rpc('get_recommendation_stats')
   ]); if(catErr||regErr||histErr)throw catErr||regErr||histErr;
   // Catalog discovery uses Steam Storefront search suggestions for these broad terms. It is best-effort,
   // not a complete Steam catalog. Previously saved catalog entries remain candidates as well.
   const queries=['multiplayer','online co-op','local co-op','survival co-op','RPG multiplayer','strategy multiplayer','협동','멀티플레이'];
   const searchData=await pool(queries,2,async q=>{const u=new URL('https://store.steampowered.com/api/storesearch/');u.search=new URLSearchParams({term:q,l:'koreana',cc:'kr'}).toString();return await getJson(u.toString());});
   const ids=new Set<number>(); for(const d of searchData)for(const x of d.items||[]){const id=appId(x.id);if(id&&isSteamSearchApp(x))ids.add(id);}
   const {data:known,error:knownErr}=await db.from('game_catalog').select('app_id,physicality_score,analysis_version,review_sample_hash,review_sampled_at').limit(3000);if(knownErr)throw knownErr;const cached=new Map((known||[]).map(x=>[Number(x.app_id),x]));for(const x of known||[])ids.add(Number(x.app_id));
   const registeredIds=new Set((registered||[]).map(x=>Number(x.app_id))); for(const id of registeredIds)ids.delete(id);
   if(ids.size===0)throw new Error('Steam search returned no candidates.');
   const candidateIds=[...ids];
   for(let i=candidateIds.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[candidateIds[i],candidateIds[j]]=[candidateIds[j],candidateIds[i]];}
   candidateIds.length=Math.min(candidateIds.length,60);
   const candidates=await pool(candidateIds,4,async id=>{
   const u=new URL('https://store.steampowered.com/api/appdetails');u.search=new URLSearchParams({appids:String(id),cc:'kr',l:'koreana'}).toString();
     const raw=await getJson(u.toString());const root=raw[String(id)];if(!root?.success||root.data?.type!=='game')return null;
     const d=root.data;const reviewUrl=new URL('https://api.steampowered.com/IUserReviewsService/GetAppReviews/v1/');
     reviewUrl.searchParams.set('input_json',JSON.stringify({appid:id,filter:1,review_type:0,purchase_type:1,languages:['all'],num_per_page:20,cursor:'*'}));
     const reviewResponse=await getJson(reviewUrl.toString());const reviewData=reviewResponse.response||{};const summary=reviewData.query_summary||{};
     const sample=reviewData.reviews||[];const hash=await sampleHash(sample);const old=cached.get(id);const reused=old?.review_sample_hash===hash&&old?.physicality_score!==null&&old?.physicality_score!==undefined;
     const physical=reused?{score:Number(old.physicality_score),confidence:String(old.analysis_version||'').endsWith(':medium')?'medium':'low'}:assessPhysicality(sample);
     const catsSteam=(d.categories||[]).map((x:any)=>x.description);const multi=catsSteam.some((x:string)=>/multi[- ]player|co-op|shared\/split screen|cross-platform multiplayer|remote play together|멀티\s*플레이어|협동|PvP|공유\s*\/\s*분할 화면|원격 플레이/i.test(x));
     const price=d.price_overview||null;const langs=String(d.supported_languages||'');const k=/(korean|한국어)/i.test(langs);
     const rc=Number(summary.total_reviews||0),positive=Number(summary.total_positive||0),pct=rc?positive*100/rc:null;
     const entry={app_id:id,name:d.name,header_image:d.header_image||null,genres:(d.genres||[]).map((x:any)=>x.description),description:String(d.short_description||'').replace(/<[^>]*>/g,' ').slice(0,4000),release_date:d.release_date?.date||null,release_coming_soon:!!d.release_date?.coming_soon,final_price:d.is_free?0:price?Math.round(price.final/100):null,original_price:d.is_free?0:price?Math.round(price.initial/100):null,discount_percent:price?.discount_percent??0,discount_end:null,early_access:!!d.is_early_access||catsSteam.some((x:string)=>/early access|얼리 액세스/i.test(x)),korean_supported:k,steam_url:`https://store.steampowered.com/app/${id}/?l=koreana`,review_count:rc,positive_count:positive,positive_percent:pct,multiplayer:multi,supported_languages:langs,steam_categories:catsSteam,physicality_score:physical.score,analysis_version:`review-keyword-sample-v1:${physical.confidence}`,review_sample_hash:hash,review_sampled_at:reused?old.review_sampled_at:new Date().toISOString(),reviews:sample};
     return entry;
   });
   const games=candidates.filter(Boolean) as any[];if(!games.length)throw new Error('No valid Steam game detail records were returned.');
   const catalogRows=games.map(({reviews,...row})=>({...row,updated_at:new Date().toISOString()}));
   const now=todayKst();
   const selected=selectDailyRecommendations({games,categories:cats||[],registeredIds:[...registeredIds],history:history||[],day:now});
   if(!selected.length)throw new Error('No multiplayer recommendations qualified. Existing recommendations were kept.');
   const {data:commit,error:commitErr}=await db.rpc('commit_daily_recommendations',{p_day:now,p_rows:selected,p_catalog:catalogRows});if(commitErr||!commit?.ok)throw commitErr||new Error(commit?.message||'Atomic catalog and recommendation update failed');
   await db.from('refresh_runs').update({status:'succeeded',finished_at:new Date().toISOString(),details:{candidates:games.length,recommendations:selected.length,day:now}}).eq('id',run.id);
   return Response.json({ok:true,candidates:games.length,recommendations:selected.length,day:now},{headers:cors});
 }catch(e){await db.from('refresh_runs').update({status:'failed',finished_at:new Date().toISOString(),error:String(e?.message||e)}).eq('id',run?.id);return Response.json({ok:false,error:String(e?.message||e)},{status:500,headers:cors});}
});
