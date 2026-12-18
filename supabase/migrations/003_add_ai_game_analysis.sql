alter table public.game_catalog
  add column if not exists ai_category_name text,
  add column if not exists ai_genre_tags text[] not null default '{}',
  add column if not exists ai_summary text,
  add column if not exists ai_review_summary text,
  add column if not exists physical_difficulty smallint check (physical_difficulty between 1 and 5),
  add column if not exists control_difficulty smallint check (control_difficulty between 1 and 5),
  add column if not exists ai_input_hash text,
  add column if not exists ai_analyzed_at timestamptz;

create or replace function public.register_steam_game(p_app_id bigint,p_owner_name text,p_steam_data jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare next_position bigint;
begin
 perform pg_advisory_xact_lock(hashtext('registered_games_order'));
 perform pg_advisory_xact_lock(hashtext('recommendation_registration'));
 if exists(select 1 from registered_games where app_id=p_app_id) then return jsonb_build_object('ok',false,'message','이미 등록된 게임입니다.'); end if;
 insert into game_catalog(app_id,name,header_image,genres,description,release_date,release_coming_soon,final_price,original_price,discount_percent,discount_end,early_access,korean_supported,steam_url,updated_at,review_count,positive_count,positive_percent,multiplayer,supported_languages,steam_categories,physicality_score,analysis_version,review_sample_hash,review_sampled_at,ai_category_name,ai_genre_tags,ai_summary,ai_review_summary,physical_difficulty,control_difficulty,ai_input_hash,ai_analyzed_at)
 values(p_app_id,p_steam_data->>'name',p_steam_data->>'header_image',coalesce(array(select jsonb_array_elements_text(p_steam_data->'genres')), '{}'),p_steam_data->>'description',p_steam_data->>'release_date',coalesce((p_steam_data->>'release_coming_soon')::boolean,false),(p_steam_data->>'final_price')::integer,(p_steam_data->>'original_price')::integer,coalesce((p_steam_data->>'discount_percent')::integer,0),(p_steam_data->>'discount_end')::timestamptz,coalesce((p_steam_data->>'early_access')::boolean,false),(p_steam_data->>'korean_supported')::boolean,p_steam_data->>'steam_url',now(),(p_steam_data->>'review_count')::integer,(p_steam_data->>'positive_count')::integer,(p_steam_data->>'positive_percent')::numeric,(p_steam_data->>'multiplayer')::boolean,p_steam_data->>'supported_languages',coalesce(array(select jsonb_array_elements_text(p_steam_data->'steam_categories')), '{}'),(p_steam_data->>'physicality_score')::numeric,p_steam_data->>'analysis_version',p_steam_data->>'review_sample_hash',(p_steam_data->>'review_sampled_at')::timestamptz,p_steam_data->>'ai_category_name',coalesce(array(select jsonb_array_elements_text(p_steam_data->'ai_genre_tags')), '{}'),p_steam_data->>'ai_summary',p_steam_data->>'ai_review_summary',(p_steam_data->>'physical_difficulty')::smallint,(p_steam_data->>'control_difficulty')::smallint,p_steam_data->>'ai_input_hash',(p_steam_data->>'ai_analyzed_at')::timestamptz)
 on conflict(app_id) do update set name=excluded.name,header_image=excluded.header_image,genres=excluded.genres,description=excluded.description,release_date=excluded.release_date,release_coming_soon=excluded.release_coming_soon,final_price=excluded.final_price,original_price=excluded.original_price,discount_percent=excluded.discount_percent,discount_end=excluded.discount_end,early_access=excluded.early_access,korean_supported=excluded.korean_supported,steam_url=excluded.steam_url,updated_at=now(),review_count=excluded.review_count,positive_count=excluded.positive_count,positive_percent=excluded.positive_percent,multiplayer=excluded.multiplayer,supported_languages=excluded.supported_languages,steam_categories=excluded.steam_categories,physicality_score=excluded.physicality_score,analysis_version=excluded.analysis_version,review_sample_hash=excluded.review_sample_hash,review_sampled_at=excluded.review_sampled_at,ai_category_name=excluded.ai_category_name,ai_genre_tags=excluded.ai_genre_tags,ai_summary=excluded.ai_summary,ai_review_summary=excluded.ai_review_summary,physical_difficulty=excluded.physical_difficulty,control_difficulty=excluded.control_difficulty,ai_input_hash=excluded.ai_input_hash,ai_analyzed_at=excluded.ai_analyzed_at;
 select coalesce(max(position),0)+1 into next_position from registered_games;
 insert into registered_games(app_id,owner_name,position) values(p_app_id,left(trim(p_owner_name),60),next_position);
 delete from daily_recommendations where app_id=p_app_id;
 return jsonb_build_object('ok',true);
exception when unique_violation then return jsonb_build_object('ok',false,'message','이미 등록되었거나 목록이 동시에 변경되었습니다. 새로고침 후 다시 시도해 주세요.');
end $$;
revoke all on function public.register_steam_game(bigint,text,jsonb) from public;
grant execute on function public.register_steam_game(bigint,text,jsonb) to service_role;

create or replace function public.commit_daily_recommendations(p_day date,p_rows jsonb,p_catalog jsonb)
returns jsonb language plpgsql security definer set search_path=public as $$
declare row_count integer; distinct_count integer; missing_count integer; catalog_count integer; catalog_distinct_count integer;
begin
 perform pg_advisory_xact_lock(hashtext('daily_recommendation_commit'));
 perform pg_advisory_xact_lock(hashtext('recommendation_registration'));
 if jsonb_typeof(p_rows)<>'array' or jsonb_typeof(p_catalog)<>'array' then raise exception 'Recommendation and catalog rows must be arrays'; end if;
 select count(*),count(distinct (x.value->>'app_id')::bigint) into catalog_count,catalog_distinct_count from jsonb_array_elements(p_catalog) as x(value);
 if catalog_count<>catalog_distinct_count then raise exception 'Catalog contains duplicate App IDs'; end if;
 insert into game_catalog(app_id,name,header_image,genres,description,release_date,release_coming_soon,final_price,original_price,discount_percent,discount_end,early_access,korean_supported,steam_url,updated_at,review_count,positive_count,positive_percent,multiplayer,supported_languages,steam_categories,physicality_score,analysis_version,review_sample_hash,review_sampled_at,ai_category_name,ai_genre_tags,ai_summary,ai_review_summary,physical_difficulty,control_difficulty,ai_input_hash,ai_analyzed_at)
 select (x.value->>'app_id')::bigint,x.value->>'name',x.value->>'header_image',coalesce(array(select jsonb_array_elements_text(x.value->'genres')),'{}'),x.value->>'description',x.value->>'release_date',coalesce((x.value->>'release_coming_soon')::boolean,false),(x.value->>'final_price')::integer,(x.value->>'original_price')::integer,coalesce((x.value->>'discount_percent')::integer,0),(x.value->>'discount_end')::timestamptz,coalesce((x.value->>'early_access')::boolean,false),(x.value->>'korean_supported')::boolean,x.value->>'steam_url',coalesce((x.value->>'updated_at')::timestamptz,now()),(x.value->>'review_count')::integer,(x.value->>'positive_count')::integer,(x.value->>'positive_percent')::numeric,(x.value->>'multiplayer')::boolean,x.value->>'supported_languages',coalesce(array(select jsonb_array_elements_text(x.value->'steam_categories')),'{}'),(x.value->>'physicality_score')::numeric,x.value->>'analysis_version',x.value->>'review_sample_hash',(x.value->>'review_sampled_at')::timestamptz,x.value->>'ai_category_name',coalesce(array(select jsonb_array_elements_text(x.value->'ai_genre_tags')),'{}'),x.value->>'ai_summary',x.value->>'ai_review_summary',(x.value->>'physical_difficulty')::smallint,(x.value->>'control_difficulty')::smallint,x.value->>'ai_input_hash',(x.value->>'ai_analyzed_at')::timestamptz
 from jsonb_array_elements(p_catalog) as x(value)
 on conflict(app_id) do update set name=excluded.name,header_image=excluded.header_image,genres=excluded.genres,description=excluded.description,release_date=excluded.release_date,release_coming_soon=excluded.release_coming_soon,final_price=excluded.final_price,original_price=excluded.original_price,discount_percent=excluded.discount_percent,discount_end=excluded.discount_end,early_access=excluded.early_access,korean_supported=excluded.korean_supported,steam_url=excluded.steam_url,updated_at=excluded.updated_at,review_count=excluded.review_count,positive_count=excluded.positive_count,positive_percent=excluded.positive_percent,multiplayer=excluded.multiplayer,supported_languages=excluded.supported_languages,steam_categories=excluded.steam_categories,physicality_score=excluded.physicality_score,analysis_version=excluded.analysis_version,review_sample_hash=excluded.review_sample_hash,review_sampled_at=excluded.review_sampled_at,ai_category_name=excluded.ai_category_name,ai_genre_tags=excluded.ai_genre_tags,ai_summary=excluded.ai_summary,ai_review_summary=excluded.ai_review_summary,physical_difficulty=excluded.physical_difficulty,control_difficulty=excluded.control_difficulty,ai_input_hash=excluded.ai_input_hash,ai_analyzed_at=excluded.ai_analyzed_at;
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
