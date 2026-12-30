import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { B2Storage } from './b2.ts';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT ?? '3000');
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;

const b2 = new B2Storage({
  endpoint: process.env.B2_ENDPOINT ?? '',
  region: process.env.B2_REGION ?? 'us-east-005',
  bucket: process.env.B2_BUCKET ?? '',
  keyId: process.env.B2_KEY_ID ?? '',
  appKey: process.env.B2_APP_KEY ?? '',
});

const META_APP_SECRET = (process.env.META_APP_SECRET ?? '').trim();
const META_VERIFY_TOKEN = (process.env.META_VERIFY_TOKEN ?? '').trim();
const META_ACCESS_TOKEN = (process.env.META_ACCESS_TOKEN ?? '').trim();
const MEDIA_SIGNING_SECRET = (process.env.MEDIA_SIGNING_SECRET_v1 ?? '').trim();

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function verifyMetaSignature(rawBody: Buffer, sigHeader: string | undefined): boolean {
  if (!sigHeader || !sigHeader.startsWith('sha256=') || !META_APP_SECRET) return false;
  const expected = sigHeader.slice('sha256='.length).toLowerCase();
  const actual = createHmac('sha256', META_APP_SECRET).update(rawBody).digest('hex');
  return safeEqual(actual, expected);
}

function detectAudioMagic(bytes: Uint8Array): { kind: string; mime: string; ext: string } {
  if (bytes.length >= 12) {
    const ascii4to8 = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
    if (ascii4to8 === 'ftyp') return { kind: 'mp4/m4a', mime: 'audio/mp4', ext: 'm4a' };
    const ascii0to4 = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    if (ascii0to4 === 'OggS') return { kind: 'ogg', mime: 'audio/ogg', ext: 'ogg' };
    if (ascii0to4 === 'RIFF') return { kind: 'wav', mime: 'audio/wav', ext: 'wav' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xf0) === 0xf0) {
    return { kind: 'aac-adts', mime: 'audio/aac', ext: 'aac' };
  }
  return { kind: 'unknown', mime: 'application/octet-stream', ext: 'bin' };
}

function isAllowedMetaMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'lookaside.fbsbx.com' ||
    host.endsWith('.fbsbx.com') ||
    host.endsWith('.fbcdn.net') ||
    host.endsWith('.cdninstagram.com')
  );
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^::ffff:/, '');
  if (lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
    return true;
  }
  const parts = lower.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return isIP(ip) !== 0;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function assertSafeMetaUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') throw new Error('non-https-url');
  if (isIP(parsed.hostname) !== 0 || !isAllowedMetaMediaHost(parsed.hostname)) {
    throw new Error('disallowed-media-host');
  }
  const resolved = await lookup(parsed.hostname, { all: true });
  if (resolved.length === 0 || resolved.some((entry) => isPrivateOrLoopbackIp(entry.address))) {
    throw new Error('disallowed-resolved-ip');
  }
  return parsed;
}

function signReplayToken(rid: string, uid: string, ttlSeconds = 120): string | null {
  if (!MEDIA_SIGNING_SECRET) return null;
  const payload = {
    aud: 'ig_replay',
    rid,
    uid,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    jti: createHash('sha256').update(`${rid}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 16),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `v1.v1.${payloadB64}`;
  const sig = createHmac('sha256', MEDIA_SIGNING_SECRET).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}

function verifyReplayToken(token: string): { rid: string; uid: string } | null {
  if (!MEDIA_SIGNING_SECRET) return null;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1' || parts[1] !== 'v1') return null;
  const signingInput = `${parts[0]}.${parts[1]}.${parts[2]}`;
  const expectedSig = createHmac('sha256', MEDIA_SIGNING_SECRET).update(signingInput).digest('base64url');
  if (!safeEqual(parts[3]!, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[2]!, 'base64url').toString('utf8'));
    if (parsed.aud !== 'ig_replay' || typeof parsed.exp !== 'number' || parsed.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return { rid: String(parsed.rid), uid: String(parsed.uid) };
  } catch {
    return null;
  }
}

async function fetchMetaAudio(rawUrl: string): Promise<Uint8Array> {
  let currentUrl = rawUrl;
  let res: Response | null = null;
  for (let hop = 0; hop <= 3; hop++) {
    await assertSafeMetaUrl(currentUrl);
    const headers: Record<string, string> = { 'User-Agent': 'curl/8.14.1', Accept: '*/*' };
    if (hop === 0 && META_ACCESS_TOKEN) headers.Authorization = `Bearer ${META_ACCESS_TOKEN}`;
    res = await fetch(currentUrl, { headers, redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new Error('redirect-missing-location');
      const nextUrl = new URL(loc, currentUrl).toString();
      await assertSafeMetaUrl(nextUrl);
      currentUrl = nextUrl;
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) {
    await res?.body?.cancel().catch(() => {});
    throw new Error(`download-failed-${res?.status ?? 0}`);
  }
  if ((res.headers.get('content-type') ?? '').startsWith('text/html')) {
    await res.body.cancel().catch(() => {});
    throw new Error('html-login-wall');
  }

  const contentLength = Number(res.headers.get('content-length') ?? '0');
  if (contentLength > MAX_AUDIO_BYTES) {
    await res.body.cancel().catch(() => {});
    throw new Error('exceeds-16mb');
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_AUDIO_BYTES) {
          await reader.cancel();
          throw new Error('exceeds-16mb');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function transcodeOggToM4a(oggBytes: Uint8Array): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), 'again-ffmpeg-'));
  const inPath = join(dir, 'in.ogg');
  const outPath = join(dir, 'out.m4a');
  try {
    await writeFile(inPath, oggBytes);
    await execFileAsync('ffmpeg', ['-y', '-i', inPath, '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', outPath], {
      timeout: 15_000,
    });
    return new Uint8Array(await readFile(outPath));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function sendInstagramAudioReply(
  igAccountId: string,
  recipientId: string,
  mediaUrl: string
): Promise<{ ok: boolean; status: number; body: string }> {
  const res = await fetch(`https://graph.facebook.com/v21.0/${igAccountId}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${META_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      recipient: { id: recipientId },
      message: {
        attachment: {
          type: 'audio',
          payload: { url: mediaUrl },
        },
      },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.text();
  return { ok: res.ok, status: res.status, body };
}

const app = new Hono();

app.get('/health', (c) => c.json({ ok: true, service: 'again-node-spike' }));

app.get('/api/instagram/webhook', (c) => {
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');
  if (mode === 'subscribe' && token && META_VERIFY_TOKEN && safeEqual(token, META_VERIFY_TOKEN) && challenge) {
    return c.text(challenge, 200);
  }
  return c.text('Forbidden', 403);
});

app.post('/api/instagram/webhook', async (c) => {
  const rawBody = Buffer.from(await c.req.arrayBuffer());
  if (!verifyMetaSignature(rawBody, c.req.header('x-hub-signature-256'))) {
    return c.text('Invalid signature', 401);
  }

  const payload = JSON.parse(rawBody.toString('utf8'));
  const proto = c.req.header('x-forwarded-proto') ?? 'https';
  const host = c.req.header('host') ?? `localhost:${PORT}`;
  const publicBase = `${proto}://${host}`;

  for (const entry of payload?.entry ?? []) {
    const igAccountId = String(entry?.id ?? '17841476306871177');
    for (const item of entry?.messaging ?? []) {
      const msg = item?.message;
      if (!msg || msg.is_echo) continue;

      const senderId = String(item?.sender?.id ?? 'unknown');
      const mid = String(msg?.mid ?? 'unknown');
      const eventTs = Number(item?.timestamp ?? Date.now());
      const midHash = createHash('sha256').update(mid).digest('hex');
      const processedKey = `spike/processed/${midHash}.json`;

      try {
        const existing = await b2.headObject(processedKey);
        if (existing.exists) {
          console.log(JSON.stringify({ event: 'spike_duplicate_suppressed', midHash: midHash.slice(0, 12) }));
          continue;
        }

        const text = typeof msg?.text === 'string' ? msg.text.trim().toLowerCase() : '';
        const attachments = Array.isArray(msg?.attachments) ? msg.attachments : [];
        let messageFailed = false;

        for (let attIdx = 0; attIdx < attachments.length; attIdx++) {
          const att = attachments[attIdx];
          if (att?.type !== 'audio' || typeof att?.payload?.url !== 'string') continue;

          try {
            const bytes = await fetchMetaAudio(att.payload.url);
            const magic = detectAudioMagic(bytes);
            if (magic.kind === 'unknown') {
              console.warn(JSON.stringify({ event: 'spike_unsupported_magic', senderId, attIdx }));
              continue;
            }

            const sha256 = createHash('sha256').update(bytes).digest('hex');
            const baseId = `${midHash.slice(0, 24)}_${attIdx}`;
            const origRid = `${baseId}.orig.${magic.ext}`;
            await b2.putObject(`spike/${senderId}/${origRid}`, bytes, magic.mime);

            let replayRid = origRid;
            let replayMime = magic.mime;
            let replaySize = bytes.byteLength;
            if (magic.kind === 'ogg') {
              const m4aBytes = await transcodeOggToM4a(bytes);
              replayRid = `${baseId}.replay.m4a`;
              replayMime = 'audio/mp4';
              replaySize = m4aBytes.byteLength;
              await b2.putObject(`spike/${senderId}/${replayRid}`, m4aBytes, replayMime);
            }

            await b2.putObject(
              `spike/${senderId}/meta/${replayRid}.json`,
              JSON.stringify({ userId: senderId, rid: replayRid, mime: replayMime, deletedAt: null, eventTs }),
              'application/json'
            );

            const latestRes = await b2.getObject(`spike/${senderId}/latest.json`);
            let shouldUpdateLatest = true;
            if (latestRes.ok) {
              const prevLatest = (await latestRes.json().catch(() => null)) as { eventTs?: number } | null;
              if (prevLatest && typeof prevLatest.eventTs === 'number' && prevLatest.eventTs > eventTs) {
                shouldUpdateLatest = false;
              }
            } else {
              await latestRes.body?.cancel().catch(() => {});
            }

            if (shouldUpdateLatest) {
              await b2.putObject(
                `spike/${senderId}/latest.json`,
                JSON.stringify({ rid: replayRid, origRid, kind: magic.kind, origSize: bytes.byteLength, replaySize, sha256, eventTs }),
                'application/json'
              );
            }

            console.log(
              JSON.stringify({
                event: 'spike_b2_saved',
                senderId,
                origRid,
                replayRid,
                kind: magic.kind,
                origSize: bytes.byteLength,
                replaySize,
                sha256Prefix: sha256.slice(0, 12),
              })
            );
          } catch (attErr) {
            const errMsg = attErr instanceof Error ? attErr.message : String(attErr);
            const isPermanent =
              errMsg.includes('download-failed-403') ||
              errMsg.includes('download-failed-410') ||
              errMsg.includes('exceeds-16mb') ||
              errMsg.includes('disallowed');
            console.error(JSON.stringify({ event: 'spike_attachment_error', senderId, attIdx, permanent: isPermanent, error: errMsg }));
            if (!isPermanent) messageFailed = true;
          }
        }

        if (text === 'spike-replay') {
          if (!MEDIA_SIGNING_SECRET) {
            return c.text('Signing secret not configured', 503);
          }
          const latestRes = await b2.getObject(`spike/${senderId}/latest.json`);
          if (!latestRes.ok) {
            await latestRes.body?.cancel().catch(() => {});
            console.log(JSON.stringify({ event: 'spike_replay_no_clip', senderId }));
          } else {
            const latest = (await latestRes.json()) as { rid: string };
            const token = signReplayToken(latest.rid, senderId, 120);
            if (!token) return c.text('Signing secret not configured', 503);
            const replayUrl = `${publicBase}/media/r/${token}`;
            const sendRes = await sendInstagramAudioReply(igAccountId, senderId, replayUrl);
            console.log(JSON.stringify({ event: 'spike_replay_sent', senderId, ok: sendRes.ok, status: sendRes.status }));
            if (!sendRes.ok && sendRes.status >= 500) messageFailed = true;
          }
        }

        if (!messageFailed) {
          await b2.putObject(processedKey, JSON.stringify({ midHash, completedAt: Date.now() }), 'application/json');
        }
      } catch (msgErr) {
        console.error(JSON.stringify({ event: 'spike_message_error', senderId, error: msgErr instanceof Error ? msgErr.message : String(msgErr) }));
      }
    }
  }

  return c.text('EVENT_RECEIVED', 200);
});

app.get('/media/r/:token', async (c) => {
  if (!MEDIA_SIGNING_SECRET) {
    return c.text('Signing secret not configured', 503);
  }
  const claims = verifyReplayToken(c.req.param('token'));
  if (!claims) return c.text('Unauthorized', 401);

  const metaRes = await b2.getObject(`spike/${claims.uid}/meta/${claims.rid}.json`);
  if (!metaRes.ok) {
    await metaRes.body?.cancel().catch(() => {});
    return c.text('Not Found', 404);
  }
  const meta = (await metaRes.json().catch(() => null)) as { userId?: string; deletedAt?: string | null; mime?: string } | null;
  if (!meta || meta.userId !== claims.uid || meta.deletedAt !== null) {
    return c.text('Not Found', 404);
  }

  const key = `spike/${claims.uid}/${claims.rid}`;
  const rangeHeader = c.req.header('if-range') ? undefined : c.req.header('range');
  const b2Res = await b2.getObject(key, rangeHeader);

  if (b2Res.status === 404) return c.text('Not Found', 404);
  if (b2Res.status === 416) {
    const head = await b2.headObject(key);
    return new Response('Range Not Satisfiable', {
      status: 416,
      headers: { 'Content-Range': `bytes */${head.contentLength}` },
    });
  }

  const headers = new Headers();
  headers.set('Content-Type', meta.mime ?? b2Res.headers.get('content-type') ?? 'audio/mp4');
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Disposition', 'inline');
  headers.set('Cache-Control', 'private, no-store, max-age=0');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  const contentRange = b2Res.headers.get('content-range');
  if (contentRange) headers.set('Content-Range', contentRange);
  const contentLength = b2Res.headers.get('content-length');
  if (contentLength) headers.set('Content-Length', contentLength);

  console.log(JSON.stringify({ event: 'spike_media_served', path: '/media/r/[REDACTED]', status: b2Res.status }));
  return new Response(b2Res.body, { status: b2Res.status, headers });
});

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(JSON.stringify({ event: 'node_spike_listening', port: info.port }));
});
