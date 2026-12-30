# System Architecture — again.

**Last Updated:** 2026-12-29  
**Runtime:** Node.js (v24+) + TypeScript + Hono  
**Storage:** Backblaze B2 (Private S3-Compatible Audio Bucket) + Supabase PostgreSQL (Metadata & Durable Inbox)

---

## 1. High-Level Architecture

```mermaid
flowchart LR
    IG["Instagram User"] -->|DM Voice Note / Command| Meta["Meta Graph / IG Messaging API"]
    Meta -->|POST /api/instagram/webhook| Server["Node.js + Hono Server"]
    Server -->|1. Verify HMAC-SHA256 & Persist Event| Supa[("Supabase PostgreSQL")]
    Server -->|2. Trigger Async Worker| Supa
    Server -->|3. Download Temp Media| Meta
    Server -->|4. Put Binary| B2[("Backblaze B2 (Private Bucket)")]
    Server -->|5. Update Metadata| Supa
    Server -->|6. Send Confirmation / Replay| Meta
    Meta -->|7. Fetch Short-Lived Signed Media| Server
```

---

## 2. Target Durable Processing Pipeline (Planned P0)

> **Phase 0 Spike Note:** The current `src/node-spike.ts` processes audio synchronously before returning `200` and uses Backblaze B2 marker files (`spike/processed/...`, `spike/{uid}/meta/...`) without a Supabase database. The Supabase inbox and fenced-lease pipeline below is the **planned P0 architecture**.

1. **Receive & Verify Webhook:** `POST /api/instagram/webhook` reads raw body bytes and verifies `X-Hub-Signature-256` against `META_APP_SECRET` (`401` fail closed).
2. **Persist Event (Before 200 OK):** Insert into Supabase `webhook_events` (`event_key = 'instagram:' + mid`, `status = 'pending'`). Duplicate `event_key` returns `200 OK` idempotently; DB failure returns `503`.
3. **Wake Worker & Acknowledge:** Return `200 EVENT_RECEIVED` immediately and trigger in-process `drainWebhookInbox()` (backed by a periodic PostgreSQL sweep so restarts never lose pending events).
4. **Claim with Lease:** `claim_webhook_event` RPC (`FOR UPDATE SKIP LOCKED`) sets `status = 'processing'`, UUID `lease_token`, and `lease_expires_at = now() + 120s`.
5. **Retrieve Media (Verified Live Quirks):**
   - Fetch temporary `lookaside.fbsbx.com` `payload.url` with `Authorization: Bearer <META_ACCESS_TOKEN>` on hop 0, **`User-Agent: curl/8.14.1`** (or non-edge UA to avoid `www.facebook.com` login-wall redirect), `redirect: 'manual'` (up to 3 HTTPS hops), and `15_000 ms` timeout.
6. **Validate Media & Streaming Hash:**
   - Enforce `<= 16_777_216` bytes (16 MB cap).
   - Reject `text/html` login walls and inspect magic bytes (`ftyp` for `.m4a`/`.mp4`, `OggS` for `.ogg`, `RIFF` for `.wav`, ADTS for `.aac`)—do **not** trust `Content-Type` alone (Meta serves both `.m4a` and `.ogg` voice notes as `video/mp4`).
   - Compute `SHA-256` via `node:crypto` `createHash('sha256')`.
7. **Upload to Backblaze B2:** Upload to private bucket (`v1/{user_id}/{recording_uuid}.{ext}`) via S3 `PutObject`.
8. **Store Metadata & Retryable Confirmation:** Call `create_recording_atomic` RPC (allocates `AG-0001`, updates `storage_used_bytes`), persist a `confirmation_status = 'pending'` state (or outbox) so Send API confirmation retries remain durable even after recording save, and call fenced `complete_webhook_event` once delivered within the 24h window.

---

## 3. Outbound Replay Delivery (`/media/r/:token`)

- Meta's Send API (`type: "audio"`) requires an HTTPS URL Meta's servers can fetch without custom headers.
- Generate a path-scoped HMAC-SHA256 token (`v1.<kid>.<payload>.<sig>`, `120s` TTL, `aud: 'ig_replay'`) pointing to `GET https://<domain>/media/r/<token>`.
- **Planned P0:** On fetch, verify HMAC + expiry, query Supabase `recordings` for `user_id` ownership and `deleted_at IS NULL` (deleted clips return `404`), and stream from Backblaze B2 with `Cache-Control: private, no-store, max-age=0` and `Referrer-Policy: no-referrer`. *(In the Phase 0 `src/node-spike.ts`, ownership and `deletedAt === null` are checked against the B2 `meta/{rid}.json` record.)*

---

## 4. Platform Separation (Future WhatsApp Readiness)

Keep Instagram-specific webhook parsing, media download, and Send API calls isolated under `src/channels/instagram/`, keeping core domain logic independent.
