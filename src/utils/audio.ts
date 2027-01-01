import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 15_000;

export interface AudioMagicInfo {
  kind: 'mp4/m4a' | 'ogg' | 'wav' | 'aac-adts' | 'unknown';
  mime: string;
  ext: string;
}

export function detectAudioMagic(bytes: Uint8Array): AudioMagicInfo {
  if (bytes.length >= 12) {
    const ascii4to8 = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
    if (ascii4to8 === 'ftyp') return { kind: 'mp4/m4a', mime: 'audio/mp4', ext: 'm4a' };
    const ascii0to4 = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    if (ascii0to4 === 'OggS') return { kind: 'ogg', mime: 'audio/ogg', ext: 'ogg' };
    if (ascii0to4 === 'RIFF') {
      const ascii8to12 = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
      if (ascii8to12 === 'WAVE') return { kind: 'wav', mime: 'audio/wav', ext: 'wav' };
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xf0) === 0xf0) {
    return { kind: 'aac-adts', mime: 'audio/aac', ext: 'aac' };
  }
  return { kind: 'unknown', mime: 'application/octet-stream', ext: 'bin' };
}

export function isAllowedMetaMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'lookaside.fbsbx.com' ||
    host.endsWith('.fbsbx.com') ||
    host.endsWith('.fbcdn.net') ||
    host === 'cdninstagram.com' ||
    host.endsWith('.cdninstagram.com')
  );
}

export function isPrivateOrLoopbackIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return true;

  const lower = ip.toLowerCase();
  if (family === 6) {
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrLoopbackIp(lower.slice('::ffff:'.length));
    }
    if (lower === '::1' || lower === '::') return true;
    const firstHextet = parseInt(lower.split(':')[0] || '0', 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    return false;
  }

  const parts = lower.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export async function assertSafeMetaUrl(rawUrl: string): Promise<URL> {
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

export async function fetchMetaAudio(
  rawUrl: string,
  accessToken: string,
  maxBytes = MAX_AUDIO_BYTES
): Promise<Uint8Array> {
  let currentUrl = rawUrl;
  let res: Response | null = null;

  for (let hop = 0; hop <= 3; hop++) {
    await assertSafeMetaUrl(currentUrl);
    const headers: Record<string, string> = { 'User-Agent': 'curl/8.14.1', Accept: '*/*' };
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
  if (contentLength > maxBytes) {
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
        if (total > maxBytes) {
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

export async function transcodeOggToM4a(oggBytes: Uint8Array): Promise<Uint8Array> {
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
