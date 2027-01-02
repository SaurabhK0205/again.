import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export interface ReplayClaims {
  aud: 'ig_replay';
  rid: string;
  uid: string;
  exp: number;
  jti: string;
}

export interface ExportClaims {
  aud: 'ig_export';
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

function signScopedToken(
  payload: ReplayClaims | ExportClaims,
  signingSecret: string,
  kid = 'v1'
): string | null {
  if (!signingSecret) return null;
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `v1.${kid}.${payloadB64}`;
  const sig = createHmac('sha256', signingSecret).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}

function verifyScopedToken(
  token: string,
  secretsByKid: Record<string, string>
): Record<string, unknown> | null {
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
    const parsed = JSON.parse(Buffer.from(parts[2]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (
      typeof parsed.uid !== 'string' ||
      typeof parsed.exp !== 'number' ||
      typeof parsed.jti !== 'string' ||
      parsed.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function signReplayToken(
  recordingId: string,
  userId: string,
  signingSecret: string,
  ttlSeconds = 120,
  kid = 'v1'
): string | null {
  return signScopedToken(
    {
      aud: 'ig_replay',
      rid: recordingId,
      uid: userId,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      jti: randomBytes(16).toString('hex'),
    },
    signingSecret,
    kid
  );
}

export function verifyReplayToken(
  token: string,
  secretsByKid: Record<string, string>
): ReplayClaims | null {
  const parsed = verifyScopedToken(token, secretsByKid);
  if (!parsed || parsed.aud !== 'ig_replay' || typeof parsed.rid !== 'string') {
    return null;
  }
  return parsed as unknown as ReplayClaims;
}

export function signExportToken(
  userId: string,
  signingSecret: string,
  ttlSeconds = 900,
  kid = 'v1'
): string | null {
  return signScopedToken(
    {
      aud: 'ig_export',
      uid: userId,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      jti: randomBytes(16).toString('hex'),
    },
    signingSecret,
    kid
  );
}

export function verifyExportToken(
  token: string,
  secretsByKid: Record<string, string>
): ExportClaims | null {
  const parsed = verifyScopedToken(token, secretsByKid);
  if (!parsed || parsed.aud !== 'ig_export') {
    return null;
  }
  return parsed as unknown as ExportClaims;
}

export function generateRecoveryCode(): { fullCode: string; lookupId: string; storedHash: string } {
  const lookupId = randomBytes(4).toString('hex').toUpperCase();
  const secret = randomBytes(8).toString('hex').toUpperCase();
  const fullCode = `AG-REC-${lookupId}-${secret.slice(0, 4)}-${secret.slice(4, 8)}-${secret.slice(8, 12)}-${secret.slice(12, 16)}`;
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(secret, salt, 32).toString('hex');
  return {
    fullCode,
    lookupId,
    storedHash: `v1$${salt}$${hash}`,
  };
}

export function parseRecoveryCode(raw: string): { lookupId: string; secret: string } | null {
  const cleaned = raw.trim().toUpperCase();
  const grouped = /^AG-REC-([A-F0-9]{8})-([A-F0-9]{4})-([A-F0-9]{4})-([A-F0-9]{4})-([A-F0-9]{4})$/.exec(cleaned);
  if (grouped) {
    return {
      lookupId: grouped[1]!,
      secret: `${grouped[2]!}${grouped[3]!}${grouped[4]!}${grouped[5]!}`,
    };
  }
  const compact = /^AG-REC-([A-F0-9]{8})-([A-F0-9]{16})$/.exec(cleaned);
  if (compact) {
    return { lookupId: compact[1]!, secret: compact[2]! };
  }
  return null;
}

export function verifyRecoverySecret(secret: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
    return false;
  }
  const derived = scryptSync(secret.toUpperCase(), parts[1], 32).toString('hex');
  return safeEqual(derived, parts[2]);
}
