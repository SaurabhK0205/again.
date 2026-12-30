import { Hono } from 'hono';

export interface Env {
  META_APP_SECRET: string;
  META_VERIFY_TOKEN: string;
  META_ACCESS_TOKEN?: string;
  MEDIA_SIGNING_SECRET_v1?: string;
  SPIKE_BUCKET?: R2Bucket;
}

interface ReplayTokenPayload {
  aud: string;
  rid: string;
  uid: string;
  exp: number;
  jti: string;
}

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;

const app = new Hono<{ Bindings: Env }>();

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i]! ^ bb[i]!;
  }
  return diff === 0;
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function base64UrlEncode(data: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str: string): Uint8Array | null {
  try {
    const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export async function verifyMetaSignature(
  rawBody: ArrayBuffer | Uint8Array,
  signatureHeader: string | undefined,
  appSecret: string
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const expectedHex = signatureHeader.slice('sha256='.length).toLowerCase();
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(appSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, rawBody);
  return constantTimeEqual(toHex(sig), expectedHex);
}

export async function signReplayToken(payload: ReplayTokenPayload, secret: string, kid = 'v1'): Promise<string> {
  const payloadB64 = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `v1.${kid}.${payloadB64}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifyReplayToken(token: string, secret: string): Promise<ReplayTokenPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1' || parts[1] !== 'v1') return null;
  const signingInput = `${parts[0]}.${parts[1]}.${parts[2]}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const sigBytes = base64UrlDecode(parts[3]!);
  if (!sigBytes) return null;
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes,
    new TextEncoder().encode(signingInput)
  );
  if (!valid) return null;
  const payloadBytes = base64UrlDecode(parts[2]!);
  if (!payloadBytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as ReplayTokenPayload;
    if (parsed.aud !== 'ig_replay' || parsed.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function detectAudioMagic(bytes: Uint8Array): string {
  if (bytes.length >= 12) {
    const ascii4to8 = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
    if (ascii4to8 === 'ftyp') return 'mp4/m4a';
    const ascii0to4 = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    if (ascii0to4 === 'OggS') return 'ogg';
    if (ascii0to4 === 'RIFF') return 'wav';
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xf0) === 0xf0) {
    return 'aac-adts';
  }
  return 'unknown';
}

function magicToMime(magic: string): string {
  switch (magic) {
    case 'mp4/m4a':
      return 'audio/mp4';
    case 'ogg':
      return 'audio/ogg';
    case 'wav':
      return 'audio/wav';
    case 'aac-adts':
      return 'audio/aac';
    default:
      return 'application/octet-stream';
  }
}

function isAllowedMetaMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
  return (
    host === 'lookaside.fbsbx.com' ||
    host.endsWith('.fbsbx.com') ||
    host.endsWith('.fbcdn.net') ||
    host.endsWith('.cdninstagram.com')
  );
}

async function readBoundedPrefix(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxBytes - total;
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
        total += value.byteLength;
      }
    }
    await reader.cancel().catch(() => {});
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const ch of chunks) {
    merged.set(ch, offset);
    offset += ch.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function fetchMediaBounded(
  rawUrl: string,
  accessToken?: string
): Promise<{ ok: boolean; status: number; authMode: string; redirectHosts: string[]; contentType: string; bytes?: Uint8Array; error?: string }> {
  let currentUrl = rawUrl;
  let authMode = accessToken ? 'bearer-hop0' : 'none';
  const redirectHosts: string[] = [];
  let res: Response | null = null;

  for (let hop = 0; hop <= 3; hop++) {
    const parsedHop = new URL(currentUrl);
    if (parsedHop.protocol !== 'https:' || !isAllowedMetaMediaHost(parsedHop.hostname)) {
      return { ok: false, status: 0, authMode, redirectHosts, contentType: '', error: 'disallowed-media-host' };
    }
    const headers: Record<string, string> = {
      'User-Agent': 'curl/8.14.1',
      Accept: '*/*',
    };
    if (hop === 0 && accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    res = await fetch(currentUrl, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) {
        return { ok: false, status: res.status, authMode, redirectHosts, contentType: '', error: 'redirect-missing-location' };
      }
      const nextUrl = new URL(loc, currentUrl);
      if (nextUrl.protocol !== 'https:' || !isAllowedMetaMediaHost(nextUrl.hostname)) {
        return { ok: false, status: res.status, authMode, redirectHosts, contentType: '', error: 'disallowed-redirect-host' };
      }
      redirectHosts.push(`${nextUrl.hostname}${nextUrl.pathname}`);
      currentUrl = nextUrl.toString();
      continue;
    }
    break;
  }

  if (!res || !res.ok || !res.body) {
    await res?.body?.cancel().catch(() => {});
    return { ok: false, status: res?.status ?? 0, authMode, redirectHosts, contentType: res?.headers.get('content-type') ?? '' };
  }

  const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
  if (contentType.startsWith('text/html')) {
    const htmlSnippet = await readBoundedPrefix(res.body, 4096);
    const titleMatch = htmlSnippet.match(/<title[^>]*>([^<]{0,120})<\/title>/i);
    return {
      ok: false,
      status: res.status,
      authMode,
      redirectHosts,
      contentType,
      error: `html-login-wall:${titleMatch?.[1] ?? 'no-title'}`,
    };
  }

  const contentLength = Number(res.headers.get('content-length') ?? '0');
  if (contentLength > MAX_AUDIO_BYTES) {
    await res.body.cancel().catch(() => {});
    return { ok: false, status: res.status, authMode, redirectHosts, contentType: '', error: 'exceeds-16mb-header' };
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
          return { ok: false, status: res.status, authMode, redirectHosts, contentType: '', error: 'exceeds-16mb-stream' };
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

  return {
    ok: true,
    status: res.status,
    authMode,
    redirectHosts,
    contentType,
    bytes: combined,
  };
}

app.get('/health', (c) => c.json({ ok: true, service: 'again-spike-staging', r2Enabled: Boolean(c.env.SPIKE_BUCKET) }));

app.get('/api/instagram/webhook', (c) => {
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');

  if (!c.env.META_VERIFY_TOKEN) {
    return c.text('Verify token not configured', 503);
  }
  if (mode === 'subscribe' && token && constantTimeEqual(token, c.env.META_VERIFY_TOKEN) && challenge) {
    return c.text(challenge, 200);
  }
  return c.text('Forbidden', 403);
});

app.post('/api/instagram/webhook', async (c) => {
  if (!c.env.META_APP_SECRET) {
    return c.text('App secret not configured', 503);
  }
  const rawBody = await c.req.arrayBuffer();
  const sigHeader = c.req.header('x-hub-signature-256');
  const valid = await verifyMetaSignature(rawBody, sigHeader, c.env.META_APP_SECRET);
  if (!valid) {
    console.warn(JSON.stringify({ event: 'webhook_sig_invalid' }));
    return c.text('Invalid signature', 401);
  }

  let payload: any;
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return c.text('Bad JSON', 400);
  }

  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  for (const entry of entries) {
    const messaging = Array.isArray(entry?.messaging) ? entry.messaging : [];
    for (const item of messaging) {
      const msg = item?.message;
      if (!msg || msg.is_echo) continue;

      const senderId = String(item?.sender?.id ?? 'unknown');
      const mid = String(msg?.mid ?? 'unknown');
      const eventTs = Number(item?.timestamp ?? Date.now());
      const midHash = toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(mid)));
      const processedKey = `spike/processed/${midHash}.json`;

      if (c.env.SPIKE_BUCKET) {
        const already = await c.env.SPIKE_BUCKET.head(processedKey);
        if (already) continue;
      }

      const attachments = Array.isArray(msg?.attachments) ? msg.attachments : [];
      let messageFailed = false;

      for (let attIdx = 0; attIdx < attachments.length; attIdx++) {
        const att = attachments[attIdx];
        if (att?.type !== 'audio' || typeof att?.payload?.url !== 'string') continue;

        const downloaded = await fetchMediaBounded(att.payload.url, c.env.META_ACCESS_TOKEN);
        if (!downloaded.ok || !downloaded.bytes) {
          console.error(
            JSON.stringify({
              event: 'spike_media_download_failed',
              mid,
              attIdx,
              status: downloaded.status,
              authMode: downloaded.authMode,
              redirectHosts: downloaded.redirectHosts,
              contentType: downloaded.contentType,
              error: downloaded.error ?? 'http-error',
            })
          );
          if (downloaded.status >= 500 || downloaded.status === 0) messageFailed = true;
          continue;
        }

        const magic = detectAudioMagic(downloaded.bytes);
        if (magic === 'unknown') {
          console.warn(JSON.stringify({ event: 'spike_unsupported_magic', mid, attIdx }));
          continue;
        }
        const detectedMime = magicToMime(magic);
        const sha256 = toHex(await crypto.subtle.digest('SHA-256', downloaded.bytes));

        if (c.env.SPIKE_BUCKET) {
          const rid = `${midHash.slice(0, 24)}_${attIdx}`;
          const r2Key = `spike/${senderId}/${rid}`;
          await c.env.SPIKE_BUCKET.put(r2Key, downloaded.bytes, {
            httpMetadata: { contentType: detectedMime },
            customMetadata: { sha256, magic },
          });
          await c.env.SPIKE_BUCKET.put(
            `spike/${senderId}/meta/${rid}.json`,
            JSON.stringify({ userId: senderId, rid, mime: detectedMime, deletedAt: null, eventTs })
          );
          const prevObj = await c.env.SPIKE_BUCKET.get(`spike/${senderId}/latest.json`);
          const prev = prevObj ? ((await prevObj.json().catch(() => null)) as { eventTs?: number } | null) : null;
          if (!prev || typeof prev.eventTs !== 'number' || prev.eventTs <= eventTs) {
            await c.env.SPIKE_BUCKET.put(
              `spike/${senderId}/latest.json`,
              JSON.stringify({ rid, r2Key, contentType: detectedMime, byteLength: downloaded.bytes.byteLength, eventTs })
            );
          }
        }
      }

      if (c.env.SPIKE_BUCKET && !messageFailed) {
        await c.env.SPIKE_BUCKET.put(processedKey, JSON.stringify({ midHash, completedAt: Date.now() }));
      }
    }
  }

  return c.text('EVENT_RECEIVED', 200);
});

app.get('/media/r/:token', async (c) => {
  const token = c.req.param('token');
  if (!c.env.MEDIA_SIGNING_SECRET_v1 || !c.env.SPIKE_BUCKET) {
    return c.text('Not configured', 503);
  }
  const claims = await verifyReplayToken(token, c.env.MEDIA_SIGNING_SECRET_v1);
  if (!claims) {
    return c.text('Unauthorized', 401);
  }

  const metaObj = await c.env.SPIKE_BUCKET.get(`spike/${claims.uid}/meta/${claims.rid}.json`);
  if (!metaObj) return c.text('Not Found', 404);
  const meta = (await metaObj.json().catch(() => null)) as { userId?: string; deletedAt?: string | null } | null;
  if (!meta || meta.userId !== claims.uid || meta.deletedAt !== null) {
    return c.text('Not Found', 404);
  }

  const r2Key = `spike/${claims.uid}/${claims.rid}`;
  const rangeHeaders = c.req.raw.headers.has('If-Range') ? undefined : c.req.raw.headers;

  let object: R2ObjectBody | null;
  try {
    object = await c.env.SPIKE_BUCKET.get(r2Key, { range: rangeHeaders });
  } catch (err) {
    if (err instanceof Error && err.message.endsWith('(10039)')) {
      const head = await c.env.SPIKE_BUCKET.head(r2Key);
      if (!head) return c.text('Not Found', 404);
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${head.size}` },
      });
    }
    throw err;
  }

  if (!object) return c.text('Not Found', 404);

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Content-Disposition', 'inline');
  headers.set('Cache-Control', 'private, no-store, max-age=0');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');

  if (object.range && 'offset' in object.range && typeof object.range.offset === 'number' && typeof object.range.length === 'number') {
    const start = object.range.offset;
    const end = start + object.range.length - 1;
    headers.set('Content-Range', `bytes ${start}-${end}/${object.size}`);
    return new Response(object.body, { status: 206, headers });
  }

  return new Response(object.body, { status: 200, headers });
});

export default app;
