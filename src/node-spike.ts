import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

const META_APP_SECRET = process.env.META_APP_SECRET ?? '';
const META_VERIFY_TOKEN = process.env.META_VERIFY_TOKEN ?? '';
const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN ?? '';
const MEDIA_SIGNING_SECRET = process.env.MEDIA_SIGNING_SECRET_v1 ?? '';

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

function signReplayToken(rid: string, uid: string, ttlSeconds = 120): string {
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
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:') throw new Error('non-https-url');
    const headers: Record<string, string> = { 'User-Agent': 'curl/8.14.1', Accept: '*/*' };
    if (hop === 0 && META_ACCESS_TOKEN) headers.Authorization = `Bearer ${META_ACCESS_TOKEN}`;
    res = await fetch(currentUrl, { headers, redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new Error('redirect-missing-location');
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    break;
  }
  if (!res || !res.ok || !res.body) throw new Error(`download-failed-${res?.status ?? 0}`);
  if ((res.headers.get('content-type') ?? '').startsWith('text/html')) {
    await res.body.cancel().catch(() => {});
    throw new Error('html-login-wall');
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_AUDIO_BYTES) throw new Error('exceeds-16mb');
  return buf;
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
      const text = typeof msg?.text === 'string' ? msg.text.trim().toLowerCase() : '';

      for (const att of msg?.attachments ?? []) {
        if (att?.type === 'audio' && typeof att?.payload?.url === 'string') {
          const bytes = await fetchMetaAudio(att.payload.url);
          const magic = detectAudioMagic(bytes);
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          const baseId = mid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
          const origRid = `${baseId}.orig.${magic.ext}`;
          await b2.putObject(`spike/${senderId}/${origRid}`, bytes, magic.mime);

          let replayRid = origRid;
          let replaySize = bytes.byteLength;
          if (magic.kind === 'ogg') {
            const m4aBytes = await transcodeOggToM4a(bytes);
            replayRid = `${baseId}.replay.m4a`;
            replaySize = m4aBytes.byteLength;
            await b2.putObject(`spike/${senderId}/${replayRid}`, m4aBytes, 'audio/mp4');
          }

          await b2.putObject(
            `spike/${senderId}/latest.json`,
            JSON.stringify({ rid: replayRid, origRid, kind: magic.kind, origSize: bytes.byteLength, replaySize, sha256 }),
            'application/json'
          );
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
        }
      }

      if (text === 'spike-replay') {
        const latestRes = await b2.getObject(`spike/${senderId}/latest.json`);
        if (!latestRes.ok) {
          console.log(JSON.stringify({ event: 'spike_replay_no_clip', senderId }));
          continue;
        }
        const latest = (await latestRes.json()) as { rid: string };
        const token = signReplayToken(latest.rid, senderId, 120);
        const replayUrl = `${publicBase}/media/r/${token}`;
        const sendRes = await sendInstagramAudioReply(igAccountId, senderId, replayUrl);
        console.log(JSON.stringify({ event: 'spike_replay_sent', senderId, ok: sendRes.ok, status: sendRes.status, response: sendRes.body.slice(0, 200) }));
      }
    }
  }

  return c.text('EVENT_RECEIVED', 200);
});

app.get('/media/r/:token', async (c) => {
  const claims = verifyReplayToken(c.req.param('token'));
  if (!claims) return c.text('Unauthorized', 401);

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
  headers.set('Content-Type', b2Res.headers.get('content-type') ?? 'audio/mp4');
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
