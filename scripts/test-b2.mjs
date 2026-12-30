import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { B2Storage } from '../src/b2.ts';

const b2 = new B2Storage({
  endpoint: process.env.B2_ENDPOINT ?? '',
  region: process.env.B2_REGION ?? 'us-east-005',
  bucket: process.env.B2_BUCKET ?? '',
  keyId: process.env.B2_KEY_ID ?? '',
  appKey: process.env.B2_APP_KEY ?? '',
});

const key = `spike/test-4-${Date.now()}.m4a`;
const payload = randomBytes(4096);
const expectedHash = createHash('sha256').update(payload).digest('hex');

console.log('1. PUT object...');
await b2.putObject(key, payload, 'audio/mp4');

console.log('2. HEAD object...');
const head = await b2.headObject(key);
assert.equal(head.exists, true);
assert.equal(head.contentLength, payload.byteLength);

console.log('3. GET object & verify SHA-256...');
const getRes = await b2.getObject(key);
assert.equal(getRes.status, 200);
const downloaded = new Uint8Array(await getRes.arrayBuffer());
const actualHash = createHash('sha256').update(downloaded).digest('hex');
assert.equal(actualHash, expectedHash);

console.log('4. GET Range (bytes=0-127)...');
const rangeRes = await b2.getObject(key, 'bytes=0-127');
assert.equal(rangeRes.status, 206);
const rangeBytes = new Uint8Array(await rangeRes.arrayBuffer());
assert.equal(rangeBytes.byteLength, 128);

console.log('5. DELETE object & verify 404...');
await b2.deleteObject(key);
const headAfter = await b2.headObject(key);
assert.equal(headAfter.exists, false);

console.log('TEST 4 PASSED:', { key, byteLength: payload.byteLength, sha256Prefix: expectedHash.slice(0, 12) });
