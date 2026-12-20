# Instagram Day-0 Feasibility Spike & Staging Architecture — again.

**Last Updated:** 2026-12-20  
**Objective:** Prove or disprove that Instagram Messaging API delivers a downloadable audio attachment when a user **forwards** a voice note from another DM thread to `again.`, and that `again.` can store and replay it.

---

## 1. Minimal Staging Spike Architecture

The spike uses a **temporary, minimal Cloudflare Worker** (`again-spike-staging`) with **no** commands, **no** user library, **no** auth system, **no** dashboard, and **no** AI/WhatsApp:
1. `GET /api/instagram/webhook`: Responds to `hub.challenge` when `hub.verify_token` matches `SPIKE_VERIFY_TOKEN`.
2. `POST /api/instagram/webhook`:
   - Verifies `X-Hub-Signature-256` against raw bytes using `SPIKE_APP_SECRET` (fail closed `401`).
   - Parses `entry[].messaging[]`, extracts `sender.id`, `message.mid`, and `attachments[].{ type, payload }` (**redacting** query tokens/secrets before logging).
   - If `type === 'audio'` and `payload.url` exists, attempts authenticated/unauthenticated `fetch(payload.url, { redirect: 'manual' })` with `15s` timeout, logs HTTP status, `Content-Type`, `Content-Length`, and first 12 magic bytes.
   - Uploads raw bytes to a temporary private staging R2 bucket (`again-spike-staging`) if `env.SPIKE_BUCKET` is bound.
3. `POST /spike/replay` (manual developer-triggered endpoint protected by Bearer token) or inline reply on a `"spike-replay"` text message: Sends `type: "audio"` back to the tester's `IGSID` via `POST https://graph.facebook.com/v27.0/{page_id}/messages` using a short-lived signed `/media/r/:token` URL.

---

## 2. Spike Test Procedure (Tests 1–6)

### Test 1: Webhook Receipt & Signature Verification
- **Action:** Configure Meta App webhook URL to staging Worker; send a plain text DM `"ping"` from a tester IG account. Send a second `curl` request with a tampered `X-Hub-Signature-256`.
- **Expected:** Valid request returns `200` and logs sanitized `mid` + `sender.id`; tampered request returns `401`.

### Test 2: Forwarded Voice Note (Critical Go/No-Go Gate)
- **Action:** In Instagram mobile app, open a separate 1:1 DM thread containing a voice note -> long-press -> **Forward** -> send to the `again.` bot account.
- **Expected:** Inspect logged `message.attachments[]`:
  - Does Instagram allow forwarding voice notes to a Business/Creator account?
  - Is `attachments[0].type === 'audio'`?
  - Is `attachments[0].payload.url` present and downloadable?
  - Does download require `Authorization: Bearer <PAGE_ACCESS_TOKEN>` or work via signed CDN query params?

### Test 3: Direct Audio Attachment & Native Voice Note
- **Action:** Record and send a native voice note directly in the DM thread with `again.`, and send a `.m4a` audio file if supported.
- **Expected:** Compare exact `attachments[]` JSON structure, MIME type, and download headers against Test 2.

### Test 4: Staging R2 Persistence
- **Action:** Upload downloaded bytes from Test 2/3 to `again-spike-staging` R2 bucket.
- **Expected:** Verify `R2Object.size` matches downloaded byte count, `httpMetadata.contentType` is preserved, SHA-256 matches, `get()` returns identical bytes, and `delete()` removes the object.

### Test 5: Outbound Replay
- **Action:** Trigger `POST /{page_id}/messages` with `attachment: { type: "audio", payload: { url: "https://<spike-worker>/media/r/<token>" } }` within 24 hours.
- **Expected:** Tester receives and can play the audio clip inside Instagram DM; Worker logs show Meta's server fetched `/media/r/[REDACTED]` with `200` (or `206`).

### Test 6: Failure Cases (Local / Staging)
- Verify deterministic handling for:
  - Expired/403/410 Meta media URL -> polite DM or failure log, no crash.
  - Invalid URL / SSRF redirect attempt -> blocked by HTTPS + allowlist check.
  - Unsupported MIME / non-audio magic bytes -> rejected before R2 upload.
  - Oversized attachment (>16 MB) -> aborted during streaming without OOM.
  - Duplicate `mid` webhook -> idempotent `200`, no duplicate R2/DB write.
  - Queue publish failure -> recovered by Cron reconciliation.
  - R2 upload failure / Supabase failure / Instagram Send API failure -> clean error state, no orphaned R2 objects.
