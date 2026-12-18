create table if not exists public.openrouter_daily_usage (
  usage_day date primary key,
  request_count integer not null default 0 check (request_count between 0 and 15),
  updated_at timestamptz not null default now()
);

alter table public.openrouter_daily_usage enable row level security;
revoke all on public.openrouter_daily_usage from public, anon, authenticated;
grant select, insert, update on public.openrouter_daily_usage to service_role;

create or replace function public.reserve_openrouter_request()
returns jsonb language plpgsql security definer set search_path=public as $$
declare request_day date := (now() at time zone 'Asia/Seoul')::date; current_count integer;
begin
  insert into public.openrouter_daily_usage(usage_day, request_count, updated_at)
  values(request_day, 1, now())
  on conflict(usage_day) do update
    set request_count = public.openrouter_daily_usage.request_count + 1, updated_at = now()
    where public.openrouter_daily_usage.request_count < 15
  returning request_count into current_count;

  if current_count is null then
    select request_count into current_count from public.openrouter_daily_usage where usage_day = request_day;
    return jsonb_build_object('allowed', false, 'request_count', coalesce(current_count, 15), 'usage_day', request_day);
  end if;
  return jsonb_build_object('allowed', true, 'request_count', current_count, 'usage_day', request_day);
end $$;

revoke all on function public.reserve_openrouter_request() from public, anon, authenticated;
grant execute on function public.reserve_openrouter_request() to service_role;
