# Media Streaming, Hashing & Replay-Token Security — again.

**Updated:** 2026-12-29

---

## 1. Audio Ingestion, Validation & Hashing (Node.js + Backblaze B2)

- **Max Audio Size:** **16 MB (`16_777_216` bytes)** initial cap (`15_000 ms` download timeout).
- **Verified Meta CDN Behavior (`2026-12-29`):**
  - `lookaside.fbsbx.com` URLs require `Authorization: Bearer <META_ACCESS_TOKEN>` on hop 0 **and** a non-edge `User-Agent` (e.g. `curl/8.14.1`), otherwise Meta redirects to `www.facebook.com` (`text/html` login wall).
  - Meta serves both `.m4a` (`ftyp`) and `.ogg` (`OggS`) voice notes with `Content-Type: video/mp4`. Always validate **magic bytes** rather than trusting `Content-Type`.
- **Streaming & Hashing:**
  - Read response stream with bounded byte counter (`<= 16 MB`), rejecting `text/html` and invalid containers on the first chunk.
  - Compute `SHA-256` incrementally using `node:crypto` `createHash('sha256')` while buffering/streaming to Backblaze B2 `PutObject` (`@aws-sdk/client-s3` or `aws4fetch`).
  - On permanent DB failure after B2 upload, delete the orphaned B2 object.

---

## 2. Replay-Token Security (`/media/r/:token`)

- **Why URL Token Is Required:** Meta's Send API (`POST /{ig_id}/messages` with `attachment.payload.url`) fetches outbound audio from Meta's servers via `GET` without custom `Authorization` headers.
- **Endpoint:** `GET /media/r/:token` (path-scoped, never query-string).
- **Token Format:** `v1.<kid>.<payload_b64u>.<sig_b64u>` signed with HMAC-SHA256 (`120s` TTL, `aud: 'ig_replay'`, `rid`, `uid`, `jti`, `kid` for key rotation).
- **Mandatory Live Check (Planned P0 / Spike B2 Meta):** Every `GET /media/r/:token` verifies HMAC + expiry **and** checks recording ownership + `deleted_at IS NULL` (in Supabase `recordings` for P0; in Backblaze B2 `meta/{rid}.json` for `src/node-spike.ts`). Deleted recordings immediately return `404`.
- **Range & Headers:**
  - Forward HTTP `Range` to Backblaze B2 `GetObject`, returning `206 Partial Content` + `Content-Range` (or `416 Range Not Satisfiable` on invalid range).
  - Enforce `Cache-Control: private, no-store, max-age=0`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline`, and redact `/media/r/[REDACTED]` in logs.
