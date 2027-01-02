import { createHmac } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { buildIlikeContainsPattern } from '../src/db/repository.ts';
import { detectAudioMagic, isAllowedMetaMediaHost, isPrivateOrLoopbackIp } from '../src/utils/audio.ts';
import {
  generateRecoveryCode,
  parseRecoveryCode,
  signExportToken,
  signReplayToken,
  verifyExportToken,
  verifyMetaSignature,
  verifyRecoverySecret,
  verifyReplayToken,
} from '../src/utils/crypto.ts';

describe('crypto & webhook signature helpers', () => {
  it('verifies valid X-Hub-Signature-256 and rejects invalid signatures', () => {
    const secret = 'test-app-secret';
    const body = Buffer.from('{"object":"instagram","entry":[]}');
    const hex = createHmac('sha256', secret).update(body).digest('hex');

    expect(verifyMetaSignature(body, `sha256=${hex}`, secret)).toBe(true);
    expect(verifyMetaSignature(body, 'sha256=deadbeef', secret)).toBe(false);
    expect(verifyMetaSignature(body, undefined, secret)).toBe(false);
    expect(verifyMetaSignature(body, `sha256=${hex}`, '')).toBe(false);
  });

  it('signs and verifies path replay tokens with kid rotation and rejects empty secret or expiry', () => {
    expect(signReplayToken('rec-1', 'user-1', '')).toBeNull();

    const token = signReplayToken('rec-1', 'user-1', 'secret-v1', 120, 'v1');
    expect(token).not.toBeNull();

    const claims = verifyReplayToken(token!, { v1: 'secret-v1', v2: 'secret-v2' });
    expect(claims?.rid).toBe('rec-1');
    expect(claims?.uid).toBe('user-1');

    expect(verifyReplayToken(token!, { v2: 'secret-v2' })).toBeNull();
    const expired = signReplayToken('rec-1', 'user-1', 'secret-v1', -10, 'v1');
    expect(verifyReplayToken(expired!, { v1: 'secret-v1' })).toBeNull();

    // Prototype keys must return null instead of throwing
    expect(verifyReplayToken('v1.__proto__.eyJyaWQiOiIxIn0.c2ln', { v1: 'secret-v1' })).toBeNull();
    expect(verifyReplayToken('v1.constructor.eyJyaWQiOiIxIn0.c2ln', { v1: 'secret-v1' })).toBeNull();
  });
});

describe('audio validation & SSRF guards', () => {
  it('detects supported audio magic bytes and rejects unknown containers', () => {
    const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
    const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 0, 0, 0, 0]);
    const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
    const html = new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0, 0, 0, 0, 0, 0]);

    expect(detectAudioMagic(mp4)).toEqual({ kind: 'mp4/m4a', mime: 'audio/mp4', ext: 'm4a' });
    expect(detectAudioMagic(ogg)).toEqual({ kind: 'ogg', mime: 'audio/ogg', ext: 'ogg' });
    expect(detectAudioMagic(wav)).toEqual({ kind: 'wav', mime: 'audio/wav', ext: 'wav' });
    expect(detectAudioMagic(webp).kind).toBe('unknown');
    expect(detectAudioMagic(html).kind).toBe('unknown');
  });

  it('allows only Meta CDN hosts and blocks private/loopback IPs', () => {
    expect(isAllowedMetaMediaHost('lookaside.fbsbx.com')).toBe(true);
    expect(isAllowedMetaMediaHost('scontent.cdninstagram.com')).toBe(true);
    expect(isAllowedMetaMediaHost('video.xx.fbcdn.net')).toBe(true);
    expect(isAllowedMetaMediaHost('evil.example.com')).toBe(false);

    expect(isPrivateOrLoopbackIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopbackIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrLoopbackIp('10.0.0.5')).toBe(true);
    expect(isPrivateOrLoopbackIp('::1')).toBe(true);
    expect(isPrivateOrLoopbackIp('fc00::1')).toBe(true);
    expect(isPrivateOrLoopbackIp('fe80::1')).toBe(true);
    expect(isPrivateOrLoopbackIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopbackIp('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateOrLoopbackIp('157.240.22.35')).toBe(false);
  });

  it('isolates export and replay token audiences and escapes ILIKE wildcards', () => {
    const exportTok = signExportToken('user-1', 'secret-v1', 900, 'v1')!;
    const replayTok = signReplayToken('rec-1', 'user-1', 'secret-v1', 120, 'v1')!;

    expect(verifyExportToken(exportTok, { v1: 'secret-v1' })?.uid).toBe('user-1');
    expect(verifyReplayToken(exportTok, { v1: 'secret-v1' })).toBeNull();
    expect(verifyExportToken(replayTok, { v1: 'secret-v1' })).toBeNull();

    const expiredExport = signExportToken('user-1', 'secret-v1', -10, 'v1')!;
    expect(verifyExportToken(expiredExport, { v1: 'secret-v1' })).toBeNull();

    expect(buildIlikeContainsPattern('100%_a\\b')).toBe('%100\\%\\_a\\\\b%');
  });

  it('generates, parses, and verifies salted scrypt recovery codes', () => {
    const { fullCode, lookupId, storedHash } = generateRecoveryCode();
    expect(fullCode).toMatch(/^AG-REC-[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);

    const parsed = parseRecoveryCode(fullCode.toLowerCase());
    expect(parsed).not.toBeNull();
    expect(parsed?.lookupId).toBe(lookupId);
    expect(verifyRecoverySecret(parsed!.secret, storedHash)).toBe(true);
    expect(verifyRecoverySecret('0000000000000000', storedHash)).toBe(false);
    expect(parseRecoveryCode('not-a-code')).toBeNull();
  });
});
