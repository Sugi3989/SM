const allowedOrigin = 'https://sugi3989.github.io';
const corsHeaders = {
  'Access-Control-Allow-Origin': allowedOrigin,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
};

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405, headers: corsHeaders });
  if (request.headers.get('origin') !== allowedOrigin) return Response.json({ error: 'Origin not allowed' }, { status: 403, headers: corsHeaders });

  const projectUrl = Deno.env.get('SUPABASE_URL');
  const refreshSecret = Deno.env.get('REFRESH_SECRET');
  if (!projectUrl || !refreshSecret) return Response.json({ error: 'Refresh is not configured' }, { status: 503, headers: corsHeaders });

  try {
    const response = await fetch(`${projectUrl.replace(/\/$/, '')}/functions/v1/refresh-recommendations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-refresh-secret': refreshSecret },
      body: '{}',
    });
    const result = await response.json();
    return Response.json(result, { status: response.status, headers: corsHeaders });
  } catch {
    return Response.json({ error: 'Refresh request failed' }, { status: 502, headers: corsHeaders });
  }
});
