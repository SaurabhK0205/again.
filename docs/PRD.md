# Product Requirements Document (PRD) — again.

**Product Name:** `again.`  
**Tagline:** *Some voices deserve another listen.*  
**Core Proposition:** *Keep the voices that matter.*  
**Status:** Phase 0 Planning (Pre-Implementation)  
**Last Updated:** 2026-12-20

---

## 1. Problem & Product Philosophy

Meaningful voice notes get buried under tens of thousands of chat messages or lost when switching phones, clearing storage, or losing access to a thread. Existing messaging apps treat voice notes as ephemeral chat history, and AI-first tools turn personal recordings into transcripts and summaries.

**again.** is a calm, bot-first voice-note preservation service.
- **Preserve the original audio:** Never transcode unless required for platform compatibility; never run STT/transcription, voice cloning, speaker ID, or AI summaries.
- **Effortless saving:** Forwarding or sending a voice note saves it immediately without requiring upfront naming or tagging.
- **User-controlled organization:** People labels (`mom`), tags, and titles are strictly user-assigned after saving. Never infer who is speaking.
- **Privacy by restraint:** Private audio is sensitive personal data. No ads, no AI training, no behavioral analytics, no permanent public URLs, and no automatic expiry.

---

## 2. Target Audience & Surfaces

- **Target Audience:** Anyone who wants to preserve meaningful voice notes from loved ones, friends, or mentors.
- **Primary Surface (MVP):** Instagram Messaging (`@again` bot account, handle TBD).
- **Future Surface (Deferred):** WhatsApp Cloud API (subject to post-MVP feasibility & approval).
- **Optional Surface (Deferred / Post-P1):** Minimalist web companion for private playback, organization, and export.

---

## 3. Core Workflow (MVP Proof)

**Receive → Validate → Store → Confirm → Retrieve → Replay → Delete**

1. User forwards or sends a voice note to the `again.` Instagram account.
2. `again.` verifies the Meta webhook signature, validates the payload, persists the event, and acknowledges `200 OK` immediately.
3. Background worker downloads the audio before Meta's temporary URL expires, validates MIME/magic bytes/size, computes SHA-256 content hash, and writes the binary to Cloudflare R2.
4. Metadata and unique recording ID (`AG-0001`, per-user sequential or globally unique short code) are stored in Supabase PostgreSQL.
5. `again.` replies in DM confirming the save (with recording ID and optional next steps like `rename AG-0001 Mom`).
6. User retrieves and replays the recording on demand (`play AG-0001`, `play mom`, `recent`). `again.` sends the original audio back as an Instagram audio attachment within the 24-hour messaging window.
7. User can permanently delete any recording (`delete AG-0001`) or all recordings (`delete all`).

---

## 4. Command Specification

### P0 Commands (Core Loop)
- `help` — Concise list of available commands.
- `recent` — List the last 5 saved recordings with ID, label/title, and date.
- `play <id>` (e.g., `play AG-0001`) — Re-send the original audio in DM.
- `delete <id>` (e.g., `delete AG-0001`) — Request confirmation, then permanently delete from R2 and Supabase.
- `delete all` — Two-step confirmation to permanently purge all user recordings and data.

### P1 Commands (Organization & Retrieval)
- `rename <id> <label>` (e.g., `rename AG-0001 Mom`) — Assign/update user-defined title or person label.
- `favorite <id>` — Toggle favorite status.
- `play <label>` (e.g., `play mom`) — Play the user's default (or most recent) recording matching that label.
- `play <label> latest` — Play the newest recording matching that label.
- `play <label> all` — Deliver/list the collection (respecting Meta rate limits).
- `search <term>` — Basic case-insensitive substring/ILIKE search on user-assigned titles, person labels, and tags.
- `vault` — Provide authenticated link/session to the lightweight web companion (when built).
- `export` — Generate a time-limited archive/download link of the user's recordings and metadata.

---

## 5. Prioritized Scope

### P0 — Core Product (MVP)
- Instagram webhook verification (`GET`) & HMAC-SHA256 signature verification (`POST`).
- Incoming audio attachment handling & durable queue processing.
- Audio validation (MIME/magic bytes, max 16 MB initial cap, fair-use quota check).
- R2 persistence (private bucket, no public URLs) + Supabase metadata.
- Sequential human-readable recording IDs (`AG-0001`) scoped per user.
- Strict user isolation (`instagram_sender_id` ownership on every query/mutation).
- Save confirmation, on-demand audio replay, and idempotent deletion.
- Structured logging (redacting audio, URLs, tokens) and basic error handling.

### P1 — Organization & Export
- `rename`, person labels, tags, `favorite`, `recent`, `search`, `play <label> [latest|all]`, `export`.

### P2 — Reliability & Launch Readiness
- Account recovery flow, backup/restore verification, security & concurrency tests, rate limiting, deletion verification, monitoring/alerts, privacy policy & data deletion docs, Meta App Review.

### Deferred (Out of Scope for MVP)
- WhatsApp integration.
- Daily/recurring reminders (blocked by Meta 24h window without templates).
- Web companion waveform player & playback speed controls.
- Any AI features (transcription, speaker identification, summaries, semantic search).

---

## 6. Fair-Use & Retention Policy

- **No Automatic Expiry:** Recordings are kept indefinitely until deleted by the user (or legal/security necessity).
- **No Silent Deletion:** When a user hits their fair-use storage quota (e.g., 250 MB or 100 recordings on free tier), new uploads are rejected with a clear, calm explanation. Existing recordings are never deleted to make room.
- **No Lifetime Guarantee:** Terms clearly state best-effort continuity and provide `export` so users always own a copy of their data.
