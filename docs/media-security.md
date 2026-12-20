# Media Streaming, Hashing & Replay-Token Security — again.

**Verification Date:** 2026-12-20  
**Official Sources:**
- Cloudflare Workers `DigestStream`: https://developers.cloudflare.com/workers/runtime-apis/web-crypto/#digeststream
- Cloudflare Workers Streams & `tee()` backpressure: https://developers.cloudflare.com/workers/runtime-apis/streams/
- Cloudflare R2 `put()`, `FixedLengthStream`, and Range requests (`10039`): https://developers.cloudflare.com/r2/api/workers/workers-api-reference/

---

## 1. Audio Streaming, Validation & Incremental Hashing

### Runtime Behavior & Constraints (Verified from Official Docs; Runtime Tests Pending)
- **Worker Memory Limit:** `128 MB` per isolate.
- **`crypto.DigestStream('SHA-256')`:** Cloudflare Workers runtime extension (`WritableStream` with `.digest` promise and `.bytesWritten` counter) that hashes chunks incrementally without buffering the entire payload.
- **`ReadableStream.tee()` Backpressure in `workerd`:** Unlike standard WHATWG streams that can buffer unboundedly, Cloudflare's `workerd` applies backpressure from the slowest consumer branch so the faster branch throttles rather than exhausting isolate RAM.
- **`R2Bucket.put()` Stream Requirement:** Requires a known length (`Content-Length` header on `Response.body` or `FixedLengthStream(byteLength)`). Unknown-length streams throw `TypeError: Provided readable stream must have a known length`.
- **Unverified Runtime Edge Cases (Pending Phase 0 `vitest-pool-workers` Tests):** Exact cancellation propagation between `tee()` branches when `R2Bucket.put()` fails mid-stream vs. `DigestStream` erroring, and incorrect `Content-Length` mismatches on `FixedLengthStream`.

### Recommended Pipeline & Limits
- **Initial Max Audio Size:** **16 MB (`16_777_216` bytes)** — covers ~30+ minutes of `.m4a` voice notes while staying well inside the 128 MB isolate RAM ceiling even in worst-case fallback buffering.
- **Max Download Timeout:** `15_000 ms` (`AbortSignal.timeout(15_000)`).
- **Two-Path Ingestion:**
  1. **Fetch & Header Check:** `fetch(metaUrl, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })` (validating HTTPS on up to 3 redirects). Reject if `Content-Length > 16_777_216`.
  2. **First-Chunk Magic-Byte Validation:** Inspect initial bytes to verify container signature (`ftyp` for `.m4a`/`.mp4`, ADTS `0xFF 0xF1/F9` for `.aac`, `RIFF` for `.wav`, `OggS` for `.ogg`) before persisting.
  3. **Known `Content-Length` (Streaming Path):** `.tee()` stream into Branch A (`crypto.DigestStream('SHA-256')`) and Branch B (`FixedLengthStream(contentLength)` -> `env.AUDIO_BUCKET.put(r2Key, ...)`). Run both via `Promise.all`; in `catch`, explicitly `cancel()` both branches and call `env.AUDIO_BUCKET.delete(r2Key)` to clean up partial/orphaned objects.
  4. **Missing/Invalid `Content-Length` (Bounded Buffer Fallback):** Read chunks into a pre-bounded buffer capped at `16_777_216` bytes (abort immediately if exceeded), compute `crypto.subtle.digest('SHA-256', buf)`, and call `env.AUDIO_BUCKET.put(r2Key, buf, ...)`. Peak memory for one 16 MB clip is ~16–32 MB, safely under 128 MB.

---

## 2. Replay-Token Security (`/media/r/:token`)

### Threat Model & Channel Constraints
- **Why URL Token Is Required:** Meta's Send API (`POST /{ig_id}/messages` with `attachment.payload.url`) fetches outbound audio from Meta's servers via `GET` **without custom `Authorization` headers**. Ordinary browser session cookies or `Authorization: Bearer` headers cannot be used for Instagram DM replay.
- **Path Token vs. Query String:** Placing the token in the path (`/media/r/:token`) avoids query-string leakage in proxies/analytics, **but URL paths still appear in Cloudflare/HTTP access logs and browser history**.
- **Mitigations:**
  1. **Short TTL (`120s`):** Sufficient only for Meta's server-side fetch during `POST /messages`.
  2. **Live DB Ownership & Deletion Check:** Every `GET /media/r/:token` **must** query Supabase `recordings` for `id = rid AND user_id = uid AND deleted_at IS NULL`. Deleted recordings immediately return `404` even if the 120s token has not expired.
  3. **Log Redaction:** Worker application logger must sanitize `/media/r/*` to `/media/r/[REDACTED]`, and Workers Observability / Logpush must not persist raw `/media/r/` paths.

### Token Specification
- **Format:** `v1.<kid>.<payload_b64u>.<sig_b64u>` (HMAC-SHA256 via `crypto.subtle`, constant-time verification).
- **Key Rotation:** `kid` selects `MEDIA_SIGNING_SECRET_<kid>` from Worker secrets, allowing overlapping rotation without invalidating in-flight 120s tokens.
- **Payload:** `{ "aud": "ig_replay", "rid": "<recording_uuid>", "uid": "<user_uuid>", "exp": <unix_sec>, "jti": "<128bit_hex>" }`.

### HTTP Range Requests & Response Headers (Verified R2 Semantics)
`env.AUDIO_BUCKET.get(r2Key, { range: request.headers })` does **not** automatically construct HTTP `416` responses or `Content-Range` headers:
- **Valid Range (`object.range` present):** Worker must compute `start = object.range.offset`, `end = start + object.range.length - 1`, set `Content-Range: bytes ${start}-${end}/${object.size}`, and return **`206 Partial Content`**.
- **Invalid/Unsatisfiable Range:** R2 throws an error ending with **`(10039)`**. Worker must catch `(10039)`, call `env.AUDIO_BUCKET.head(r2Key)`, and return **`416 Range Not Satisfiable`** with `Content-Range: bytes */${head.size}` (or `404` if `head === null`).
- **If-Range Header:** If `request.headers.has('If-Range')`, ignore `Range` unless `If-Range` matches `object.httpEtag` (or pass `undefined` for `range`).
- **Mandatory Security Headers:**
  - `Content-Type`: exact validated audio MIME type
  - `Content-Disposition: inline`
  - `Accept-Ranges: bytes`
  - `Cache-Control: private, no-store, max-age=0` (prevents Cloudflare CDN or proxy caching)
  - `Referrer-Policy: no-referrer`
  - `X-Content-Type-Options: nosniff`
