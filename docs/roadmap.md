# Product & Engineering Roadmap — again.

**Last Updated:** 2026-12-20  
**Guiding Principle:** Prove **Receive → Validate → Store → Confirm → Retrieve → Replay → Delete** before building organization, web UI, or secondary channels.

---

## Phase 0: Pre-Build Gate & Infrastructure Setup (Requires User Approval)

1. User approves architecture, initializes Git repo (`main` + `staging`), provisions Supabase project, R2 bucket (`again-audio-staging`, `again-audio-prod`), and Cloudflare Worker (`wrangler.jsonc`).
2. User creates dedicated Instagram Professional (Business/Creator) account linked to a Facebook Page and a Meta App.
3. **Day-0 Live Instagram Spike (Critical Gate):**
   - Deploy minimal webhook receiver to staging Worker.
   - Test sending a **direct** voice note and a **forwarded** voice note from a 1:1 DM.
   - Log sanitized attachment structure (no audio/tokens) to verify `attachments[].type === 'audio'` and `payload.url` downloadability.
   - *Go/No-Go:* If Instagram strips or blocks forwarded voice notes, decide between direct-send/web-upload fallback or pivoting v1 to WhatsApp Cloud API.

---

## Phase 1: P0 — Core Preservation Loop (MVP)

- `GET/POST /api/instagram/webhook` with fail-closed `X-Hub-Signature-256` verification.
- Supabase schema (`001_initial_schema.sql` + `schema.sql` sync): `users`, `recordings`, `webhook_events`, `audit_events`, and atomic RPCs.
- Cloudflare Queue consumer (`ingest-audio`): download Meta media -> magic-byte & size validation (<= 16 MB) -> SHA-256 dedupe -> R2 private upload -> atomic DB insert (`AG-0001`) -> DM confirmation.
- P0 commands: `help`, `recent`, `play AG-0001` (via short-lived HMAC-signed `/media/replay` Worker proxy), `delete AG-0001` (2-step confirm), `delete all` (2-step confirm).
- Fair-use quota enforcement (250 MB / 500 clips) with non-destructive rejection message.
- Unit & Worker tests (`vitest` + `@cloudflare/vitest-pool-workers`) + Postgres concurrency CI tests.

---

## Phase 2: P1 — Organization & Export

- `rename <id> <label>` (user-assigned person label / title).
- `favorite <id>`, `search <term>` (case-insensitive `ILIKE` with wildcard escaping).
- `play <label>`, `play <label> latest`, `play <label> all` (rate-limit safe).
- `export`: Generate time-limited signed download bundle/links of user's recordings & JSON metadata.

---

## Phase 3: P2 — Reliability, Security & Meta App Review

- **Account Recovery:** Generate a one-time, user-storable recovery secret (`recovery_code_hash` stored via Argon2id/SHA-256 + salt) at onboarding or via `recovery` command, allowing a user who loses their Instagram account to link a new IGSID after verifying the recovery secret (with strict rate limiting and audit logging).
- **Backup & Restore:** Upgrade to Supabase Pro ($25/mo) for automated daily backups + PITR, and document R2 + Postgres restore drill.
- **Compliance & App Review:** Host static `privacy.html`, `terms.html`, `data-deletion.html` via Workers Static Assets; record end-to-end screencast; submit `instagram_manage_messages` for Meta App Review.

---

## Deferred (Post-Launch)

- WhatsApp Cloud API channel (`src/channels/whatsapp/`).
- Lightweight web companion (`vault` command).
- Scheduled reminders (only if Meta policy/templates support them cleanly).
