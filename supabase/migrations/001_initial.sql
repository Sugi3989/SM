create extension if not exists pgcrypto;

create table if not exists public.game_catalog (
  app_id bigint primary key check (app_id > 0), name text not null, header_image text, genres text[] not null default '{}', description text,
  release_date text, release_coming_soon boolean not null default false, final_price integer, original_price integer,
  discount_percent integer not null default 0, discount_end timestamptz, early_access boolean not null default false,
  korean_supported boolean, steam_url text not null, updated_at timestamptz not null default now(),
  review_count integer, positive_count integer, positive_percent numeric(5,2), multiplayer boolean,
  supported_languages text, steam_categories text[] not null default '{}', physicality_score numeric(4,3), analysis_version text,
  review_sample_hash text, review_sampled_at timestamptz
);
create table if not exists public.registered_games (
  app_id bigint primary key references public.game_catalog(app_id) on delete cascade,
  owner_name text not null, position bigint not null, created_at timestamptz not null default now(),
  constraint registered_games_position_key unique(position) deferrable initially deferred
);
create table if not exists public.recommendation_categories (
  id uuid primary key default gen_random_uuid(), name text not null unique, is_default boolean not null default false, position integer not null unique
);
create table if not exists public.daily_recommendations (
  app_id bigint primary key references public.game_catalog(app_id) on delete cascade,
  category_id uuid not null references public.recommendation_categories(id) on delete cascade,
  day date not null default (now() at time zone 'Asia/Seoul')::date, position integer not null,
  is_new_release boolean not null default false, fallback_level integer not null default 0,
  unique(category_id,position)
);
create table if not exists public.recommendation_history (
  id bigint generated always as identity primary key, app_id bigint not null references public.game_catalog(app_id) on delete cascade,
  category_id uuid references public.recommendation_categories(id) on delete set null, recommended_on date not null, created_at timestamptz not null default now()
);
create index if not exists recommendation_history_app_date on public.recommendation_history(app_id,recommended_on desc);
create table if not exists public.refresh_runs (
  id bigint generated always as identity primary key, started_at timestamptz not null default now(), finished_at timestamptz,
  status text not null check(status in ('running','succeeded','failed')), error text, details jsonb not null default '{}'
);

insert into public.recommendation_categories(name,is_default,position) values
 ('RPG',true,0),('생존',true,1),('어드벤처',true,2),('전략',true,3),('기타',true,4)
on conflict(name) do nothing;

alter table public.game_catalog enable row level security;
alter table public.registered_games enable row level security;
alter table public.recommendation_categories enable row level security;
alter table public.daily_recommendations enable row level security;
alter table public.recommendation_history enable row level security;
alter table public.refresh_runs enable row level security;
create policy "public reads catalog" on public.game_catalog for select to anon, authenticated using(true);
create policy "public reads registered" on public.registered_games for select to anon, authenticated using(true);
create policy "public edits registered" on public.registered_games for update to anon, authenticated using(true) with check(true);
create policy "public deletes registered" on public.registered_games for delete to anon, authenticated using(true);
create policy "public reads categories" on public.recommendation_categories for select to anon, authenticated using(true);
create policy "public manages categories" on public.recommendation_categories for all to anon, authenticated using(true) with check(true);
create policy "public reads recommendations" on public.daily_recommendations for select to anon, authenticated using(true);
create policy "public reads history" on public.recommendation_history for select to anon, authenticated using(true);
grant select on public.game_catalog,public.registered_games,public.recommendation_categories,public.daily_recommendations,public.recommendation_history to anon,authenticated;
grant update(owner_name) on public.registered_games to anon,authenticated;
grant delete on public.registered_games to anon,authenticated;
grant insert,delete on public.recommendation_categories to anon,authenticated;

create or replace function public.register_steam_game(p_app_id bigint,p_owner_name text,p_steam_data jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare next_position bigint;
begin
 perform pg_advisory_xact_lock(hashtext('registered_games_order'));
 perform pg_advisory_xact_lock(hashtext('recommendation_registration'));
 if exists(select 1 from registered_games where app_id=p_app_id) then return jsonb_build_object('ok',false,'message','이미 등록된 게임입니다.'); end if;
 if exists(select 1 from daily_recommendations where app_id=p_app_id) then null; end if;
 insert into game_catalog(app_id,name,header_image,genres,description,release_date,release_coming_soon,final_price,original_price,discount_percent,discount_end,early_access,korean_supported,steam_url)
 values(p_app_id,p_steam_data->>'name',p_steam_data->>'header_image',coalesce(array(select jsonb_array_elements_text(p_steam_data->'genres')), '{}'),p_steam_data->>'description',p_steam_data->>'release_date',coalesce((p_steam_data->>'release_coming_soon')::boolean,false),(p_steam_data->>'final_price')::integer,(p_steam_data->>'original_price')::integer,coalesce((p_steam_data->>'discount_percent')::integer,0),(p_steam_data->>'discount_end')::timestamptz,coalesce((p_steam_data->>'early_access')::boolean,false),(p_steam_data->>'korean_supported')::boolean,p_steam_data->>'steam_url')
 on conflict(app_id) do update set name=excluded.name,header_image=excluded.header_image,genres=excluded.genres,description=excluded.description,release_date=excluded.release_date,release_coming_soon=excluded.release_coming_soon,final_price=excluded.final_price,original_price=excluded.original_price,discount_percent=excluded.discount_percent,discount_end=excluded.discount_end,early_access=excluded.early_access,korean_supported=excluded.korean_supported,supported_languages=excluded.supported_languages,steam_categories=excluded.steam_categories,multiplayer=excluded.multiplayer,steam_url=excluded.steam_url,updated_at=now();
 select coalesce(max(position),0)+1 into next_position from registered_games;
 insert into registered_games(app_id,owner_name,position) values(p_app_id,left(trim(p_owner_name),60),next_position);
 delete from daily_recommendations where app_id=p_app_id;
 return jsonb_build_object('ok',true);
exception when unique_violation then return jsonb_build_object('ok',false,'message','이미 등록되었거나 목록이 동시에 변경되었습니다. 새로고침 후 다시 시도해 주세요.');
end $$;
revoke all on function public.register_steam_game(bigint,text,jsonb) from public;
grant execute on function public.register_steam_game(bigint,text,jsonb) to service_role;

create or replace function public.reorder_registered_games(p_app_ids bigint[])
returns void language plpgsql security definer set search_path=public as $$
begin
 perform pg_advisory_xact_lock(hashtext('registered_games_order'));
 if cardinality(p_app_ids)<>(select count(*) from registered_games) or cardinality(p_app_ids)<>(select count(distinct u.app_id) from unnest(p_app_ids) as u(app_id)) or exists(select 1 from unnest(p_app_ids) as u(app_id) left join registered_games g on g.app_id=u.app_id where g.app_id is null) then raise exception 'List changed; reload and retry'; end if;
 update registered_games g set position=u.ordinality from unnest(p_app_ids) with ordinality as u(app_id,ordinality) where g.app_id=u.app_id;
end $$;
revoke all on function public.reorder_registered_games(bigint[]) from public;
grant execute on function public.reorder_registered_games(bigint[]) to anon,authenticated;

drop function if exists public.commit_daily_recommendations(date,jsonb);
create or replace function public.commit_daily_recommendations(p_day date,p_rows jsonb,p_catalog jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare row_count integer; distinct_count integer; missing_count integer; catalog_count integer; catalog_distinct_count integer;
begin
 perform pg_advisory_xact_lock(hashtext('daily_recommendation_commit'));
 perform pg_advisory_xact_lock(hashtext('recommendation_registration'));
 if jsonb_typeof(p_rows)<>'array' or jsonb_typeof(p_catalog)<>'array' then raise exception 'Recommendation and catalog rows must be arrays'; end if;
 select count(*),count(distinct (x.value->>'app_id')::bigint) into catalog_count,catalog_distinct_count from jsonb_array_elements(p_catalog) as x(value);
 if catalog_count<>catalog_distinct_count then raise exception 'Catalog contains duplicate App IDs'; end if;
 insert into game_catalog(app_id,name,header_image,genres,description,release_date,release_coming_soon,final_price,original_price,discount_percent,discount_end,early_access,korean_supported,steam_url,updated_at,review_count,positive_count,positive_percent,multiplayer,supported_languages,steam_categories,physicality_score,analysis_version,review_sample_hash,review_sampled_at)
 select (x.value->>'app_id')::bigint,x.value->>'name',x.value->>'header_image',coalesce(array(select jsonb_array_elements_text(x.value->'genres')),'{}'),x.value->>'description',x.value->>'release_date',coalesce((x.value->>'release_coming_soon')::boolean,false),(x.value->>'final_price')::integer,(x.value->>'original_price')::integer,coalesce((x.value->>'discount_percent')::integer,0),(x.value->>'discount_end')::timestamptz,coalesce((x.value->>'early_access')::boolean,false),(x.value->>'korean_supported')::boolean,x.value->>'steam_url',coalesce((x.value->>'updated_at')::timestamptz,now()),(x.value->>'review_count')::integer,(x.value->>'positive_count')::integer,(x.value->>'positive_percent')::numeric,(x.value->>'multiplayer')::boolean,x.value->>'supported_languages',coalesce(array(select jsonb_array_elements_text(x.value->'steam_categories')),'{}'),(x.value->>'physicality_score')::numeric,x.value->>'analysis_version',x.value->>'review_sample_hash',(x.value->>'review_sampled_at')::timestamptz
 from jsonb_array_elements(p_catalog) as x(value)
 on conflict(app_id) do update set name=excluded.name,header_image=excluded.header_image,genres=excluded.genres,description=excluded.description,release_date=excluded.release_date,release_coming_soon=excluded.release_coming_soon,final_price=excluded.final_price,original_price=excluded.original_price,discount_percent=excluded.discount_percent,discount_end=excluded.discount_end,early_access=excluded.early_access,korean_supported=excluded.korean_supported,steam_url=excluded.steam_url,updated_at=excluded.updated_at,review_count=excluded.review_count,positive_count=excluded.positive_count,positive_percent=excluded.positive_percent,multiplayer=excluded.multiplayer,supported_languages=excluded.supported_languages,steam_categories=excluded.steam_categories,physicality_score=excluded.physicality_score,analysis_version=excluded.analysis_version,review_sample_hash=excluded.review_sample_hash,review_sampled_at=excluded.review_sampled_at;
 select count(*),count(distinct (x.value->>'app_id')::bigint) into row_count,distinct_count from jsonb_array_elements(p_rows) as x(value);
 if row_count<>distinct_count then raise exception 'A game cannot appear in more than one recommendation category'; end if;
 select count(*) into missing_count from jsonb_array_elements(p_rows) as x(value) left join game_catalog g on g.app_id=(x.value->>'app_id')::bigint left join recommendation_categories c on c.id=(x.value->>'category_id')::uuid where g.app_id is null or c.id is null;
 if missing_count>0 then raise exception 'Recommendation references missing game or category'; end if;
 if exists(select 1 from jsonb_array_elements(p_rows) as x(value) join registered_games r on r.app_id=(x.value->>'app_id')::bigint) then raise exception 'Registered games cannot be recommended'; end if;
 insert into recommendation_history(app_id,category_id,recommended_on)
 select (x.value->>'app_id')::bigint,(x.value->>'category_id')::uuid,p_day from jsonb_array_elements(p_rows) as x(value);
 delete from daily_recommendations where app_id is not null;
 insert into daily_recommendations(app_id,category_id,day,position,is_new_release,fallback_level)
 select (x.value->>'app_id')::bigint,(x.value->>'category_id')::uuid,p_day,(x.value->>'position')::integer,coalesce((x.value->>'is_new_release')::boolean,false),coalesce((x.value->>'fallback_level')::integer,0)
 from jsonb_array_elements(p_rows) as x(value);
 return jsonb_build_object('ok',true,'count',row_count,'day',p_day);
end $$;
revoke all on function public.commit_daily_recommendations(date,jsonb,jsonb) from public;
grant execute on function public.commit_daily_recommendations(date,jsonb,jsonb) to service_role;

create or replace function public.get_recommendation_stats()
returns table(app_id bigint,recommendation_count bigint,last_recommended_on date)
language sql security definer set search_path=public as $$
 select h.app_id,count(*)::bigint,max(h.recommended_on)
 from recommendation_history h group by h.app_id
$$;
revoke all on function public.get_recommendation_stats() from public;
grant execute on function public.get_recommendation_stats() to service_role;

create or replace function public.protect_default_category() returns trigger language plpgsql as $$ begin if old.is_default then raise exception 'Default categories cannot be deleted'; end if; return old; end $$;
create trigger protect_default_category before delete on public.recommendation_categories for each row execute function public.protect_default_category();
