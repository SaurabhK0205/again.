import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface ReplayClaims {
  aud: 'ig_replay';
  rid: string;
  uid: string;
  exp: number;
  jti: string;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyMetaSignature(
  rawBody: Buffer | Uint8Array,
  sigHeader: string | undefined,
  appSecret: string
): boolean {
  if (!sigHeader || !sigHeader.startsWith('sha256=') || !appSecret) {
    return false;
  }
  const expected = sigHeader.slice('sha256='.length).toLowerCase();
  const actual = createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqual(actual, expected);
}

export function signReplayToken(
  recordingId: string,
  userId: string,
  signingSecret: string,
  ttlSeconds = 120,
  kid = 'v1'
): string | null {
  if (!signingSecret) return null;
  const payload: ReplayClaims = {
    aud: 'ig_replay',
    rid: recordingId,
    uid: userId,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    jti: randomBytes(16).toString('hex'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `v1.${kid}.${payloadB64}`;
  const sig = createHmac('sha256', signingSecret).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}

export function verifyReplayToken(
  token: string,
  secretsByKid: Record<string, string>
): ReplayClaims | null {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  const kid = parts[1];
  if (!kid || !Object.hasOwn(secretsByKid, kid)) return null;
  const secret = secretsByKid[kid];
  if (typeof secret !== 'string' || !secret) return null;

  const signingInput = `${parts[0]}.${kid}.${parts[2]}`;
  const expectedSig = createHmac('sha256', secret).update(signingInput).digest('base64url');
  if (!parts[3] || !safeEqual(parts[3], expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(parts[2]!, 'base64url').toString('utf8')) as Partial<ReplayClaims>;
    if (
      parsed.aud !== 'ig_replay' ||
      typeof parsed.rid !== 'string' ||
      typeof parsed.uid !== 'string' ||
      typeof parsed.exp !== 'number' ||
      typeof parsed.jti !== 'string' ||
      parsed.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return parsed as ReplayClaims;
  } catch {
    return null;
  }
}
