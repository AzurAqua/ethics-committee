import { pathToFileURL } from 'node:url';

export async function runKeepalive({ supabaseUrl, publishableKey, fetchImpl = fetch }) {
  const baseUrl = supabaseUrl?.trim();
  const apiKey = publishableKey?.trim();
  if (!baseUrl) throw new Error('SUPABASE_URL is required.');
  if (!apiKey) throw new Error('SUPABASE_PUBLISHABLE_KEY is required.');

  const url = baseUrl.replace(/\/+$/, '') + '/rest/v1/service_keepalive?select=id&limit=1';
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { apikey: apiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
      redirect: 'error'
    });
  } catch {
    throw new Error('Supabase keep-alive request failed.');
  }

  if (response.status !== 200) {
    throw new Error(`Supabase keep-alive returned HTTP ${response.status}.`);
  }

  let rows;
  try {
    rows = await response.json();
  } catch {
    throw new Error('Supabase keep-alive returned invalid JSON.');
  }
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.id !== 1) {
    throw new Error('Supabase keep-alive expected exactly one row with id 1.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runKeepalive({
      supabaseUrl: process.env.SUPABASE_URL,
      publishableKey: process.env.SUPABASE_PUBLISHABLE_KEY
    });
    console.log('Supabase keep-alive succeeded.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
