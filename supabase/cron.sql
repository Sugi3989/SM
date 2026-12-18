-- Run after storing the URL and refresh secret in Supabase Vault.
-- 15:00 UTC is 00:00 the following day in Korea (KST, no DST).
select cron.schedule(
  'refresh-recommendations-kst',
  '0 15 * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/refresh-recommendations',
    headers := jsonb_build_object(
      'Content-Type','application/json',
      'x-refresh-secret',(select decrypted_secret from vault.decrypted_secrets where name = 'refresh_secret')
    ),
    body := '{}'::jsonb
  );
  $$
);
