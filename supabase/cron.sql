-- Run after storing the URL and refresh secret in Supabase Vault.
-- 00:01 UTC is 09:01 in Korea (KST, no DST).
select cron.schedule(
  'refresh-recommendations-kst',
  '1 0 * * *',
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
