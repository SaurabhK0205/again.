import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { B2Storage } from './b2.ts';
import { InstagramClient } from './channels/instagram/client.ts';
import { createSupabaseAdminClient } from './db/client.ts';
import { Repository } from './db/repository.ts';
import { CommandService } from './services/commandService.ts';
import { IngestionService } from './services/ingestionService.ts';
import { logEvent } from './utils/logger.ts';

function requireEnv(name: string): string {
  const val = (process.env[name] ?? '').trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

const port = Number(process.env.PORT ?? '3000');
const metaAppSecret = requireEnv('META_APP_SECRET');
const metaVerifyToken = requireEnv('META_VERIFY_TOKEN');
const metaAccessToken = requireEnv('META_ACCESS_TOKEN');
const signingSecretV1 = requireEnv('MEDIA_SIGNING_SECRET_v1');
const publicBaseUrl = requireEnv('PUBLIC_BASE_URL');

const supabase = createSupabaseAdminClient(
  requireEnv('SUPABASE_URL'),
  requireEnv('SUPABASE_SERVICE_ROLE_KEY')
);

const repo = new Repository(supabase);
const storage = new B2Storage({
  endpoint: requireEnv('B2_ENDPOINT'),
  region: (process.env.B2_REGION ?? 'us-east-005').trim(),
  bucket: requireEnv('B2_BUCKET'),
  keyId: requireEnv('B2_KEY_ID'),
  appKey: requireEnv('B2_APP_KEY'),
});

const ig = new InstagramClient(metaAccessToken, process.env.META_GRAPH_API_VERSION ?? 'v21.0');
const commands = new CommandService(repo, storage, ig, signingSecretV1, publicBaseUrl);
const ingestion = new IngestionService(repo, storage, ig, commands, metaAccessToken);

const app = createApp({
  repo,
  storage,
  ingestion,
  metaAppSecret,
  metaVerifyToken,
  defaultIgAccountId: (process.env.IG_ACCOUNT_ID ?? '').trim(),
  signingSecretsByKid: { v1: signingSecretV1 },
  publicBaseUrl,
});

const server = serve({ fetch: app.fetch, port }, (info) => {
  logEvent('info', 'server_listening', { port: info.port });
  void ingestion.drainWebhookInbox().catch((err) => {
    logEvent('error', 'startup_drain_failed', { error: err instanceof Error ? err.message : String(err) });
  });
});

if ('headersTimeout' in server) {
  (server as { headersTimeout: number }).headersTimeout = 15_000;
}
if ('requestTimeout' in server) {
  (server as { requestTimeout: number }).requestTimeout = 60_000;
}
if ('keepAliveTimeout' in server) {
  (server as { keepAliveTimeout: number }).keepAliveTimeout = 5_000;
}

const sweepTimer = setInterval(() => {
  void ingestion.drainWebhookInbox().catch((err) => {
    logEvent('error', 'sweep_drain_failed', { error: err instanceof Error ? err.message : String(err) });
  });
}, 60_000);
sweepTimer.unref();
