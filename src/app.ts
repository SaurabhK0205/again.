import { Zip, ZipPassThrough, strToU8 } from 'fflate';
import { Hono } from 'hono';
import type { B2Storage } from './b2.ts';
import { parseInstagramWebhook } from './channels/instagram/webhook.ts';
import type { Repository } from './db/repository.ts';
import type { IngestionService } from './services/ingestionService.ts';
import { safeEqual, verifyExportToken, verifyMetaSignature, verifyReplayToken } from './utils/crypto.ts';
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

  app.get('/privacy', (c) =>
    renderLegalPage(
      'Privacy Policy - again.',
      `<p><strong>again.</strong> preserves the voice notes you send or forward to it.</p>
<ul>
<li>We store only your audio recordings, your user-assigned labels, and minimal account identifiers needed to reply in DM.</li>
<li>We never run AI transcription, speaker identification, voice cloning, ads, or behavioral tracking.</li>
<li>Audio is stored in private Backblaze B2 object storage; metadata is stored in Supabase PostgreSQL.</li>
<li>Because Instagram DMs pass through the bot's Instagram inbox, messages and voice notes are not end-to-end encrypted against the service operator; we do not open or listen to your messages except when troubleshooting with your permission.</li>
<li>You can download everything anytime with <code>export</code> or permanently erase everything with <code>delete all</code>.</li>
</ul>`
    )
  );

  app.get('/terms', (c) =>
    renderLegalPage(
      'Terms of Service - again.',
      `<p><strong>again.</strong> is a personal voice-note preservation service provided on a best-effort basis.</p>
<ul>
<li>Free-tier fair-use limits: up to 250 MB total storage, 500 recordings, and 16 MB per clip.</li>
<li>When a limit is reached, new uploads pause without deleting any existing recordings.</li>
<li>Use <code>export</code> anytime to keep an independent backup of your recordings.</li>
</ul>`
    )
  );

  app.get('/data-deletion', (c) =>
    renderLegalPage(
      'Data Deletion - again.',
      `<p>You can permanently delete individual recordings or your entire vault directly in Instagram DM:</p>
<ul>
<li>Send <code>delete AG-0001</code> then <code>confirm delete AG-0001</code> to remove one clip.</li>
<li>Send <code>delete all</code> then <code>confirm delete all</code> to permanently delete all recordings, metadata, and Backblaze B2 object versions.</li>
</ul>`
    )
  );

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

    logEvent('info', 'vault_export_served', {
      path: '/export/[REDACTED]',
      count: recordings.length,
    });

    let cancelled = false;
    let activeAbort: AbortController | null = null;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let currentIndex = 0;
    let currentEntry: ZipPassThrough | null = null;
    let currentBytes = 0;
    let currentFileName = '';
    let finishedMeta = false;
    const metadata: Array<Record<string, unknown>> = [];

    let zip!: Zip;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        zip = new Zip((err, data, final) => {
          if (cancelled) return;
          if (err) {
            controller.error(err);
            return;
          }
          if (data && data.byteLength > 0) {
            controller.enqueue(data);
          }
          if (final) {
            controller.close();
          }
        });
      },
      async pull(controller) {
        try {
          while (controller.desiredSize !== null && controller.desiredSize > 0) {
            if (cancelled) return;

            if (activeReader) {
              const readResult = await readWithTimeout(activeReader, 30_000);
              const { done, value } = readResult;
              if (cancelled) return;
              if (!done) {
                if (value && value.byteLength > 0) {
                  currentBytes += value.byteLength;
                  currentEntry!.push(value, false);
                }
                continue;
              }
              activeReader.releaseLock();
              activeReader = null;
              activeAbort = null;
              currentEntry!.push(new Uint8Array(0), true);
              const rec = recordings[currentIndex - 1]!;
              metadata.push({
                code: rec.code,
                label: rec.person_label,
                title: rec.title,
                is_favorite: rec.is_favorite,
                orig_mime_type: rec.orig_mime_type,
                size_bytes: currentBytes,
                created_at: rec.created_at,
                file: currentFileName,
              });
              continue;
            }

            if (currentIndex < recordings.length) {
              const rec = recordings[currentIndex]!;
              currentIndex += 1;
              activeAbort = new AbortController();
              const b2Res = await deps.storage.getObject(rec.orig_key, undefined, activeAbort.signal);
              if (!b2Res.ok) {
                await b2Res.body?.cancel().catch(() => {});
                logEvent('error', 'vault_export_upstream_error', { recordingCode: rec.code, status: b2Res.status });
                controller.error(new Error(`B2 upstream error ${b2Res.status}`));
                return;
              }

              const ext = rec.orig_key.split('.').pop()?.replace(/[^a-zA-Z0-9]/g, '') || 'bin';
              const rawLabel = (rec.person_label ?? rec.title ?? '').trim();
              const slug = rawLabel
                .replace(/[^a-zA-Z0-9._-]+/g, '-')
                .replace(/^-+|-+$/g, '')
                .slice(0, 40);
              currentFileName = slug ? `${rec.code}-${slug}.${ext}` : `${rec.code}.${ext}`;
              currentEntry = new ZipPassThrough(currentFileName);
              currentBytes = 0;
              zip.add(currentEntry);

              if (b2Res.body) {
                activeReader = b2Res.body.getReader();
              } else {
                const buf = new Uint8Array(await b2Res.arrayBuffer());
                currentBytes = buf.byteLength;
                currentEntry.push(buf, true);
                metadata.push({
                  code: rec.code,
                  label: rec.person_label,
                  title: rec.title,
                  is_favorite: rec.is_favorite,
                  orig_mime_type: rec.orig_mime_type,
                  size_bytes: currentBytes,
                  created_at: rec.created_at,
                  file: currentFileName,
                });
                activeAbort = null;
              }
              continue;
            }

            if (!finishedMeta) {
              finishedMeta = true;
              const metaEntry = new ZipPassThrough('metadata.json');
              zip.add(metaEntry);
              metaEntry.push(
                strToU8(
                  JSON.stringify(
                    { exported_at: new Date().toISOString(), count: metadata.length, recordings: metadata },
                    null,
                    2
                  )
                ),
                true
              );
              zip.end();
            }
            return;
          }
        } catch (err) {
          if (!cancelled) {
            controller.error(err);
          }
        } finally {
          if (cancelled && activeReader) {
            try {
              activeReader.releaseLock();
            } catch {
              // ignore
            }
          }
        }
      },
      async cancel() {
        cancelled = true;
        activeAbort?.abort();
        if (activeReader) {
          await activeReader.cancel().catch(() => {});
          try {
            activeReader.releaseLock();
          } catch {
            // ignore
          }
          activeReader = null;
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="again-export.zip"',
        'Cache-Control': 'private, no-store, max-age=0',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  return app;
}

function renderLegalPage(title: string, bodyHtml: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
body{margin:0;background:#F9F8F6;color:#1F1E1C;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:640px;margin:48px auto;padding:0 20px}
h1{font-size:1.5rem;font-weight:600;margin-bottom:1rem}
code{background:#EFECE6;padding:2px 6px;border-radius:4px;font-size:.9em}
</style>
</head>
<body><main><h1>${title}</h1>${bodyHtml}</main></body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

async function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const readPromise = reader.read();
  // Prevent unhandled rejection if timeout settles first and reader.read() rejects later
  readPromise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void reader.cancel().catch(() => {});
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
          reject(new Error('B2 GET chunk timeout'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
