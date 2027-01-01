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
| Receive **Forwarded** Voice Note | **VERIFIED (2026-12-29)** | Tested live (`@sybaurabh` → `@again.staging`): forwarding a voice note from another 1:1 DM delivers `attachments[].type === "audio"` with `lookaside.fbsbx.com` URL and downloads cleanly (`200 OK`, `23,445 B`, `ogg` magic bytes). |
| Download Original Audio Binary | **VERIFIED (2026-12-29)** | `lookaside.fbsbx.com` requires `Authorization: Bearer <TOKEN>` on hop 0 **and** a non-edge `User-Agent` (e.g. `curl/8.14.1`), otherwise it redirects (`302`) to a `www.facebook.com` HTML login wall. Meta serves both `.m4a` (`ftyp`) and `.ogg` (`OggS`) with `Content-Type: video/mp4`, so magic-byte detection is mandatory. |
| Distinguish Voice Note vs. Generic Audio | **UNVERIFIED** | Unlike WhatsApp (`audio.voice: true`), Instagram Messaging API webhook docs only document `type: "audio"` without a documented `voice: true` boolean. |
| Outbound Audio Replay (`type: "audio"`) | **VERIFIED (2026-12-30)** | `POST /<IG_ID>/messages` accepts `m4a`/`mp4` (`200 OK`, playable in IG DM), **but rejects `.ogg` (`#100`)**. For `.ogg` forwarded voice notes, `again.` preserves the original `.ogg` in Backblaze B2 and generates a `.m4a` (`aac`) compatibility copy via `ffmpeg` at ingestion time. |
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

## 3. Hosting & Storage Feasibility (Updated 2026-12-29)

Cloudflare Workers & R2 were dropped because R2 requires a payment card on file even for the free tier. Target stack is **Node.js (v24+) + TypeScript + Hono** + **Backblaze B2** (`10 GB` free forever, no credit card required, S3-compatible) + **Supabase PostgreSQL**.

---

## 4. Remaining Prerequisites (Updated 2026-12-30)

1. **Staging IG & Meta App:** Created (`@again.staging` linked to `Again.staging` FB Page; Meta App `again.` in Development mode). Production handle and Meta App Review (`instagram_manage_messages`) remain pending for public launch.
2. **Supabase Project:** Not yet provisioned (needed for P0 durable inbox and recording metadata).
3. **Domain Name:** Not selected yet (needed for production webhook, Privacy Policy / Data Deletion URLs).
