import { Hono } from 'hono';
import type { B2Storage } from './b2.ts';
import { parseInstagramWebhook } from './channels/instagram/webhook.ts';
import type { Repository } from './db/repository.ts';
import type { IngestionService } from './services/ingestionService.ts';
import {
  safeEqual,
  signReplayToken,
  verifyExportToken,
  verifyMetaSignature,
  verifyReplayToken,
} from './utils/crypto.ts';
import { logEvent } from './utils/logger.ts';

export interface AppDependencies {
  repo: Repository;
  storage: B2Storage;
  ingestion: IngestionService;
  metaAppSecret: string;
  metaVerifyToken: string;
  defaultIgAccountId: string;
  signingSecretsByKid: Record<string, string>;
  publicBaseUrl?: string;
}

export function createApp(deps: AppDependencies): Hono {
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true, service: 'again' }));

  app.get('/api/instagram/webhook', (c) => {
    const mode = c.req.query('hub.mode');
    const token = c.req.query('hub.verify_token');
    const challenge = c.req.query('hub.challenge');

    if (!deps.metaVerifyToken) {
      return c.text('Verify token not configured', 503);
    }
    if (mode === 'subscribe' && token && safeEqual(token, deps.metaVerifyToken) && challenge) {
      return c.text(challenge, 200);
    }
    return c.text('Forbidden', 403);
  });

  app.post('/api/instagram/webhook', async (c) => {
    if (!deps.metaAppSecret) {
      return c.text('App secret not configured', 503);
    }

    const rawBody = await readRawBodyWithLimit(c.req.raw, 1024 * 1024);
    if (!rawBody) {
      return c.text('Payload Too Large', 413);
    }
    const sigHeader = c.req.header('x-hub-signature-256');
    if (!verifyMetaSignature(rawBody, sigHeader, deps.metaAppSecret)) {
      logEvent('warn', 'webhook_invalid_signature');
      return c.text('Invalid signature', 401);
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return c.text('Bad JSON', 400);
    }

    const events = parseInstagramWebhook(parsedBody, deps.defaultIgAccountId);
    if (events.length === 0) {
      return c.text('EVENT_RECEIVED', 200);
    }

    try {
      const allowed = await deps.repo.checkRateLimit('ig:webhook:global', 60, 300);
      if (!allowed) {
        logEvent('warn', 'webhook_rate_limited');
        return c.text('Too Many Requests', 429);
      }

      for (const ev of events) {
        const eventKey =
          ev.kind === 'audio'
            ? `instagram:${ev.payload.mid}:${ev.payload.attachmentIndex}`
            : `instagram:${ev.payload.mid}`;
        await deps.repo.enqueueWebhookEvent({
          eventKey,
          platform: ev.payload.platform,
          platformUserId: ev.payload.senderId,
          eventType: ev.kind,
          payloadMeta: ev.payload as unknown as Record<string, unknown>,
        });
      }
    } catch (err) {
      logEvent('error', 'webhook_persist_failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.text('Service Unavailable', 503);
    }

    setImmediate(() => {
      void deps.ingestion.drainWebhookInbox().catch((err) => {
        logEvent('error', 'inbox_drain_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });

    return c.text('EVENT_RECEIVED', 200);
  });

  app.get('/media/r/:token', async (c) => {
    if (Object.keys(deps.signingSecretsByKid).length === 0) {
      return c.text('Signing secret not configured', 503);
    }

    const claims = verifyReplayToken(c.req.param('token'), deps.signingSecretsByKid);
    if (!claims) {
      return c.text('Unauthorized', 401);
    }

    const rec = await deps.repo.getRecordingForReplay(claims.rid, claims.uid);
    if (!rec) {
      return c.text('Not Found', 404);
    }

    const rangeHeader = c.req.header('if-range') ? undefined : c.req.header('range');
    const b2Res = await deps.storage.getObject(rec.replay_key, rangeHeader);

    if (b2Res.status === 404) {
      return c.text('Not Found', 404);
    }
    if (b2Res.status === 416) {
      const head = await deps.storage.headObject(rec.replay_key);
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${head.contentLength}` },
      });
    }
    if (!b2Res.ok) {
      await b2Res.body?.cancel().catch(() => {});
      logEvent('error', 'media_replay_upstream_error', {
        recordingCode: rec.code,
        status: b2Res.status,
      });
      return c.text('Bad Gateway', 502);
    }

    const headers = new Headers();
    headers.set('Content-Type', rec.mime_type);
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Content-Disposition', 'inline');
    headers.set('Cache-Control', 'private, no-store, max-age=0');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('X-Content-Type-Options', 'nosniff');

    const contentRange = b2Res.headers.get('content-range');
    if (contentRange) headers.set('Content-Range', contentRange);
    const contentLength = b2Res.headers.get('content-length');
    if (contentLength) headers.set('Content-Length', contentLength);

    logEvent('info', 'media_replay_served', {
      path: '/media/r/[REDACTED]',
      recordingCode: rec.code,
      status: b2Res.status,
    });

    return new Response(b2Res.body, { status: b2Res.status, headers });
  });

  app.get('/export/:token', async (c) => {
    if (Object.keys(deps.signingSecretsByKid).length === 0) {
      return c.text('Signing secret not configured', 503);
    }

    const claims = verifyExportToken(c.req.param('token'), deps.signingSecretsByKid);
    if (!claims) {
      return c.text('Unauthorized', 401);
    }

    const recordings = await deps.repo.listAllActiveRecordings(claims.uid);
    const baseUrl = (deps.publicBaseUrl ?? new URL(c.req.url).origin).replace(/\/+$/, '');
    const selected =
      Object.hasOwn(deps.signingSecretsByKid, 'v1') && deps.signingSecretsByKid.v1
        ? (['v1', deps.signingSecretsByKid.v1] as const)
        : Object.entries(deps.signingSecretsByKid).find(([, v]) => typeof v === 'string' && v.length > 0);

    if (!selected) {
      return c.text('Signing secret not configured', 503);
    }
    const [signingKid, signingSecret] = selected;

    const items = recordings.map((rec) => {
      const replayToken = signReplayToken(rec.id, claims.uid, signingSecret, 120, signingKid);
      return {
        code: rec.code,
        label: rec.person_label,
        title: rec.title,
        is_favorite: rec.is_favorite,
        mime_type: rec.mime_type,
        size_bytes: rec.replay_size_bytes,
        orig_mime_type: rec.orig_mime_type,
        orig_size_bytes: rec.size_bytes,
        created_at: rec.created_at,
        download_url: replayToken ? `${baseUrl}/media/r/${replayToken}` : null,
      };
    });

    logEvent('info', 'vault_export_served', {
      path: '/export/[REDACTED]',
      count: items.length,
    });

    return new Response(JSON.stringify({ exported_at: new Date().toISOString(), count: items.length, recordings: items }, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="again-export.json"',
        'Cache-Control': 'private, no-store, max-age=0',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  return app;
}

async function readRawBodyWithLimit(req: Request, maxBytes: number): Promise<Buffer | null> {
  const contentLength = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return null;
  }
  if (!req.body) {
    return Buffer.alloc(0);
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}
