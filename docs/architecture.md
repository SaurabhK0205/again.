# System Architecture — again.

**Last Updated:** 2026-12-20  
**Runtime:** Cloudflare Workers (TypeScript + Hono)  
**Storage:** Cloudflare R2 (Audio Binaries) + Supabase PostgreSQL (Metadata & Durable State)

---

## 1. High-Level Architecture

```mermaid
flowchart LR
    IG["Instagram User"] -->|DM Voice Note / Command| Meta["Meta Graph / IG Messaging API"]
    Meta -->|POST /api/instagram/webhook| Worker["Cloudflare Worker (Ingress)"]
    Worker -->|1. Verify HMAC-SHA256 & Enqueue| Supa[("Supabase PostgreSQL")]
    Worker -->|2. Produce Job| Queue["Cloudflare Queue (ingest-audio)"]
    Queue -->|3. Consume| Consumer["Cloudflare Worker (Queue Consumer)"]
    Consumer -->|4. Download Temp Media| Meta
    Consumer -->|5. Put Binary| R2[("Cloudflare R2 (Private Bucket)")]
    Consumer -->|6. Update Metadata| Supa
    Consumer -->|7. Send Confirmation / Replay| Meta
    Meta -->|8. Fetch Short-Lived Signed Media| Worker
```

---

## 2. Durable Processing Pipeline (12-Step Lifecycle)

Webhooks must acknowledge Meta within a few seconds (`<3s` target) and must never rely on `waitUntil()` alone for critical persistence, because `waitUntil()` has no dead-letter queue or guaranteed multi-minute retry.

1. **Receive Webhook:** `POST /api/instagram/webhook` reads raw body bytes (`await request.arrayBuffer()`).
2. **Verify Signature:** Compute HMAC-SHA256 with `env.META_APP_SECRET` using `crypto.subtle` and constant-time compare against `X-Hub-Signature-256`. Fail closed (`401`) on mismatch.
3. **Validate Payload:** Parse JSON safely; extract `entry[].messaging[]` events (`mid`, `sender.id`, `attachments[]`, `message.text`). Ignore unsupported/echo events cleanly (`is_echo: true`).
4. **Persist Event (Before 200 OK):** Insert into Supabase `webhook_events` (`event_key` unique constraint on `platform:mid`, `status: 'pending'`, `queue_published_at: null`). On duplicate `event_key`, return `200 OK` idempotently. On DB failure, return `503` so Meta retries.
5. **Optimistic Enqueue & Acknowledge:** Optimistically send lightweight `{ eventId }` (<1 KB) to `env.INGEST_QUEUE.send(...)` and update `queue_published_at`. Even if `send()` fails, return `200 EVENT_RECEIVED` because the event is durably persisted; a 1-minute Cron Trigger reconciles unpublished/stale events (see `docs/failure-recovery.md`).
6. **Retrieve Media (Queue Consumer):** Claim `webhook_events` row atomically via fenced `claim_webhook_event` RPC (`status: 'processing'`, UUID `lease_token`, 120s `lease_expires_at`, `attempts++`). Fetch temporary `payload.url` with bounded `AbortSignal.timeout(15_000)` and `redirect: 'manual'` (validating HTTPS).
7. **Validate Media:** Check HTTP `Content-Length` <= `16_777_216` (16 MB initial cap), inspect first-chunk magic bytes (`.m4a`/`.mp4` `ftyp`, `.aac` ADTS, `.wav` `RIFF`, `.ogg` `OggS`), enforce streaming byte counter <= 16 MB, and verify user's fair-use quota in Supabase.
8. **Streaming Hash & Upload to R2:** When `Content-Length` is known, `.tee()` the stream into `crypto.DigestStream('SHA-256')` and `FixedLengthStream(contentLength)` -> `env.AUDIO_BUCKET.put(r2Key, readable, ...)` (with a bounded 16 MB buffer fallback for missing/mismatched `Content-Length`; see `docs/media-security.md`). Check per-user `(user_id, content_sha256)` to prevent duplicate saves.
9. **Store Metadata in Supabase:** Insert `recordings` row via `create_recording_atomic` RPC (allocates sequential `AG-0001` code per user, updates `users.storage_used_bytes`).
10. **Mark Complete:** Call fenced `complete_webhook_event(eventId, leaseToken, 'completed')` RPC so stale workers cannot overwrite newer claims.
11. **Send Confirmation:** Call Meta Send API (`POST /{version}/{ig_id}/messages`) within the 24h window with concise confirmation (`Saved as AG-0001.`).

### Failure Recovery at Every Stage
- **Meta URL expired before download:** Mark `webhook_events` `status = 'failed_expired'`, send polite DM explaining the clip could not be retrieved in time and asking to resend.
- **R2 write succeeds, Supabase insert fails:** Queue retries; on retry, `recordings` insert is retried. If permanent failure/DLQ triggers, a compensating cleanup deletes the orphaned R2 object by deterministic `r2Key`.
- **Supabase insert succeeds, DM confirmation fails (transient 5xx/429):** Queue retries; step 8-10 are idempotent via `(user_id, source_mid)` unique constraint, so it skips re-uploading and retries only the DM confirmation.
- **Dead-Letter Queue (`ingest-audio-dlq`):** Captures messages exceeding `max_retries = 3` for operator inspection without silent data loss.

---

## 3. Audio Processing Architecture

- **No Transcoding / No FFmpeg / No Python:** Store the exact original bytes received from Meta.
- **Validation in Workers:**
  - Max size: 16 MB initial cap (`16_777_216` bytes, enforced on `Content-Length` and streaming byte counter).
  - Magic-byte inspection (first chunk) to confirm actual audio container (`mp4`/`m4a`, `aac`, `wav`, `ogg`) rather than trusting `Content-Type` alone.
- **Playback Delivery (Outbound Replay):**
  - Meta's Send API (`type: "audio"`) requires an HTTPS URL Meta's servers can fetch.
  - **Pattern:** Generate a path-scoped HMAC-SHA256 signed token (`v1.<kid>.<payload>.<sig>`, `exp = now + 120s`, `aud = 'ig_replay'`) pointing to `GET https://<worker-domain>/media/r/<token>`. When Meta fetches it, the Worker verifies `kid` + HMAC + `exp`, **queries Supabase `recordings` for `deleted_at IS NULL` and `user_id` ownership**, and streams from `env.AUDIO_BUCKET.get(r2Key, { range: request.headers })` with `Cache-Control: private, no-store, max-age=0` (see `docs/media-security.md`).
  - **Why Worker Proxy over R2 S3 Presigned URLs for Bot Replay:** Keeps R2 bucket name/account ID completely hidden, allows instant revocation on `delete`, and supports `Range` requests natively via `R2Bucket.get(key, { range: request.headers })`.

---

## 4. Platform Separation (Future WhatsApp Readiness)

Keep platform-specific code isolated under `src/channels/instagram/`:
- `webhook.ts` — Meta signature verification & IG payload parser.
- `client.ts` — IG media downloader & Send API client.

Core domain services (`src/services/recordingService.ts`, `src/services/commandRouter.ts`) operate on normalized domain types (`IncomingAudioEvent`, `IncomingCommandEvent`, `OutboundReply`) without premature multi-platform abstractions.
