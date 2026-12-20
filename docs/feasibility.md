# Platform Feasibility Assessment — again.

**Verification Date:** 2026-12-20  
**Status:** Critical Pre-Build Gate — Instagram forwarded voice-note behavior requires live verification before full build.

---

## 1. Instagram Messaging API Feasibility (MVP Primary Platform)

### 1.1 Capability Matrix

| Capability | Status | Evidence & Notes |
| :--- | :--- | :--- |
| Account & Page Prerequisites | **VERIFIED** | Requires an Instagram Professional (Business or Creator) account linked to a Facebook Page, plus a Meta App subscribed to the `messages` webhook field. ([Meta IG Messaging Docs](https://developers.facebook.com/docs/messenger-platform/instagram)) |
| Webhook Signature Verification | **VERIFIED** | Meta signs `POST` webhook payloads with `X-Hub-Signature-256` (HMAC-SHA256 using App Secret) and `GET` verification uses `hub.mode=subscribe` + `hub.verify_token`. |
| Receive Direct Voice/Audio Attachment | **VERIFIED** | Incoming audio messages arrive in `entry[].messaging[].message.attachments[]` with `type: "audio"` and `payload.url`. Supported formats: `aac`, `m4a`, `wav`, `mp4` (max 25 MB). |
| Receive **Forwarded** Voice Note | **PARTIALLY VERIFIED / BLOCKED** | Meta docs confirm `type: "audio"` for direct audio messages, **but** Meta's platform applies structural restrictions to forwarded/shared media (e.g., missing `media_id` or fallback structures on certain shares). Whether forwarding a voice note *from another DM thread* to the bot delivers a downloadable `payload.url` vs. a restricted share reference is **UNVERIFIED** without a live Meta App + IG test account. |
| Download Original Audio Binary | **PARTIALLY VERIFIED** | `payload.url` is a temporary Meta CDN/Graph URL that expires quickly (often ~5 minutes) and may require Bearer/Page token auth or redirect handling. Must be downloaded immediately in background processing. |
| Distinguish Voice Note vs. Generic Audio | **UNVERIFIED** | Unlike WhatsApp (`audio.voice: true`), Instagram Messaging API webhook docs only document `type: "audio"` without a documented `voice: true` boolean. |
| Outbound Audio Replay (`type: "audio"`) | **VERIFIED** | `POST /<PAGE_ID>/messages` (or `graph.instagram.com/<IG_ID>/messages`) accepts `message.attachment: { type: "audio", payload: { url: "https://..." } }`. Public HTTPS URL required at send time (short-lived signed R2 URL or Worker proxy token URL works). |
| 24-Hour Messaging Window | **VERIFIED** | Outbound messages are permitted **only within 24 hours** of the user's last incoming message. Outside 24h, Meta returns Error Code `10` (`subcode 2018278`). `HUMAN_AGENT` tag must **not** be used for automated reminders. |
| App Review (`instagram_manage_messages`) | **BLOCKED / UNVERIFIED** | Standard Access restricts messaging to app roles (Admin/Developer/Tester). Public launch requires Meta App Review with screencast, privacy policy, and data deletion callback. |

### 1.2 Critical Blocker & Day-0 Spike
Because **forwarding a voice note** is the primary ingestion gesture for `again.`, **Phase 0 must include a minimal live webhook spike** (once user creates the IG Professional account + Meta App) to test:
1. Direct voice note sent to `@again_bot` -> inspect exact webhook JSON, MIME type, URL auth, and downloadability.
2. Voice note **forwarded** from a 1:1 DM to `@again_bot` -> inspect whether Instagram even allows forwarding voice notes to another account and what `attachments[]` payload Meta sends.

If Instagram blocks or strips audio from forwarded voice notes, the fallback UX is: users record/send directly or share/upload via the lightweight web companion, OR pivot primary ingestion to WhatsApp.

---

## 2. WhatsApp Cloud API Feasibility (Future Platform — Deferred)

| Capability | Status | Evidence & Notes |
| :--- | :--- | :--- |
| Receive Voice Note & Forwarded Flag | **VERIFIED** | Webhook delivers `type: "audio"` with `audio.id`, `mime_type` (`audio/ogg; codecs=opus`), `sha256`, `voice: true`, and `forwarded: true`. ([Meta WhatsApp Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api)) |
| Two-Step Media Download | **VERIFIED** | Step 1: `GET /{version}/{media-id}` with Bearer token -> returns temporary `url` (5-min expiry). Step 2: `GET {url}` with Bearer token -> binary `.ogg`/Opus. |
| Outbound Native Voice Note | **VERIFIED** | Supports sending audio attachments (and `voice: true` for native voice-note bubble playback with `.ogg`/Opus). |
| 24-Hour Customer Service Window | **VERIFIED** | Free-form replies allowed within 24h of user's last message; outside 24h requires paid pre-approved templates. |
| Pricing & Phone Number | **VERIFIED** | Incoming messages are free. First 1,000 service messages/month are free, then per-message market rates apply. Requires a dedicated phone number not tied to personal WhatsApp + payment method on Meta Business account. |

**Architectural Implication:** Keep Instagram-specific webhook parsing, media download, and Send API calls behind a clean `ChannelAdapter` interface (`src/channels/instagram/`), without building WhatsApp code or premature multi-channel abstractions in MVP.

---

## 3. Cloudflare Hosting Feasibility

| Requirement | Cloudflare Capability | Verdict |
| :--- | :--- | :--- |
| Webhook Verification & Signature Check | Workers (`crypto.subtle` HMAC-SHA256) | **VERIFIED — Ideal fit** |
| Async Media Download & R2 Upload | Cloudflare Queues consumer (Paid: up to 5 min CPU, 128 MB RAM) | **VERIFIED — Fits audio <= 16 MB** |
| Object Storage & Signed Playback | Cloudflare R2 (`env.BUCKET` binding + `aws4fetch` presigned URLs or Worker streaming proxy) | **VERIFIED — Ideal fit ($0 egress)** |
| PostgreSQL Metadata | Supabase via `@supabase/supabase-js` (PostgREST over HTTPS) | **VERIFIED — No TCP pooling issues** |
| Audio Validation & Hashing | Pure JS/TS header magic-byte check + `crypto.subtle.digest('SHA-256', ...)` | **VERIFIED — No FFmpeg/Python needed for MVP** |

**Free Tier Caveat:** Workers Free has a **10ms CPU limit** per invocation and **10,000 Queues operations/day** (Queues actually require **Workers Paid $5/mo** for production queue consumers/higher CPU). See `docs/cloudflare-architecture.md` for exact limits.

---

## 4. Blocked / Unverified Items Requiring User Action

1. **Instagram Account & Meta App:** Not created. Blocks live webhook payload inspection for forwarded voice notes.
2. **Domain Name:** Not selected. Needed for production Worker custom domain, Meta Privacy Policy / Data Deletion URLs, and optional web companion.
3. **Cloudflare Workers Paid ($5/mo):** Required once Queues or >10ms CPU (e.g., 16 MB audio hashing/streaming) are used reliably.
