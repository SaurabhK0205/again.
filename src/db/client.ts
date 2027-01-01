import { createClient, type SupabaseClient } from '@supabase/supabase-js';

function boundedSupabaseFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const signal = init?.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);
  return fetch(input, { ...init, signal });
}

export function createSupabaseAdminClient(url: string, serviceRoleKey: string): SupabaseClient {
  if (!url || !serviceRoleKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  }
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: boundedSupabaseFetch },
  });
}
