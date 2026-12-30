import { describe, it, expect } from 'vitest';
import { verifyMetaSignature, signReplayToken, verifyReplayToken, detectAudioMagic } from '../src/index.js';

describe('again-spike-staging security & media helpers', () => {
  it('verifies valid X-Hub-Signature-256 and rejects tampered signatures', async () => {
    const secret = 'test-secret-123';
    const body = new TextEncoder().encode('{"object":"instagram","entry":[]}');
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, body);
    const hex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    expect(await verifyMetaSignature(body, `sha256=${hex}`, secret)).toBe(true);
    expect(await verifyMetaSignature(body, 'sha256=deadbeef', secret)).toBe(false);
    expect(await verifyMetaSignature(body, undefined, secret)).toBe(false);
  });

  it('signs and verifies path replay tokens and rejects expired tokens', async () => {
    const secret = 'signing-secret';
    const now = Math.floor(Date.now() / 1000);
    const validToken = await signReplayToken(
      { aud: 'ig_replay', rid: 'r1', uid: 'u1', exp: now + 120, jti: 'j1' },
      secret
    );
    const expiredToken = await signReplayToken(
      { aud: 'ig_replay', rid: 'r1', uid: 'u1', exp: now - 10, jti: 'j2' },
      secret
    );

    const claims = await verifyReplayToken(validToken, secret);
    expect(claims?.rid).toBe('r1');
    expect(claims?.uid).toBe('u1');
    expect(await verifyReplayToken(expiredToken, secret)).toBeNull();
    expect(await verifyReplayToken(validToken, 'wrong-secret')).toBeNull();
  });

  it('detects audio container magic bytes', () => {
    const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
    const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 0, 0, 0, 0]);
    const invalid = new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0, 0, 0, 0, 0, 0]);

    expect(detectAudioMagic(mp4)).toBe('mp4/m4a');
    expect(detectAudioMagic(ogg)).toBe('ogg');
    expect(detectAudioMagic(invalid)).toBe('unknown');
  });
});
