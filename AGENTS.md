# AGENTS.md — again.

Operational instructions for AI coding agents working in `again.`.

---

## 1. Product & Engineering Invariants

- **Product Identity:** `again.` is a calm, privacy-first voice-note preservation bot (Instagram Messaging MVP). Never add AI transcription, speaker identification, summaries, ads, or behavioral tracking.
- **Project Independence:** `again.` is completely independent of `reeler` and `found_iphone4s`. Never share databases, R2 buckets, Workers, or secrets with them.
- **Architecture:** Cloudflare Workers-native TypeScript (Hono) + Cloudflare Queues + Cloudflare R2 + Supabase PostgreSQL (`@supabase/supabase-js` over HTTPS).
- **Schema Sync:** Every database change must update `supabase/migrations/`, `schema.sql`, and TypeScript types in the same PR.

---

## 2. Branching, PRs & Verification

- **Protected Branches:** Never commit or push directly to `main` or `staging`.
- **Commit Identity & Trailers:** Always use repo-local Git identity `saurabhk0205 <saurabhk0205@gmail.com>` (never work/global Git credentials). **Never add `Co-authored-by` trailers** or any AI co-author attribution to commit messages.
- **Workflow:** Branch from `staging` (`feat/*`, `fix/*`, `chore/*`, `docs/*`) -> PR to `staging` -> verify on staging Worker -> promotion PR from `staging` to `main`.
- **Verification Before Completion (GRAVITAS):**
  - Ground before mutating: read target files, callers, and tests first.
  - Report only observed command/test results. Never fabricate passes or hide unverified platform behavior.
  - Required checks (once code exists): `npm run lint`, `npm run typecheck`, `npm test`, `npm audit --audit-level=high`.

---

## 3. Security Rules (Fail Closed)

1. Verify `X-Hub-Signature-256` against raw request bytes on every `POST` webhook; fail closed in all non-local environments.
2. Never expose `SUPABASE_SERVICE_ROLE_KEY`, `META_APP_SECRET`, or R2 credentials to clients or logs.
3. Never use permanent public R2 URLs. Serve audio only via path-scoped, short-lived (120s) HMAC-signed Worker proxy tokens (`/media/r/:token`, never query-string tokens) after verifying `user_id` ownership and `deleted_at IS NULL` in Supabase.
4. Never log audio bytes, temporary Meta media URLs, `/media/r/:token` values, tokens, or recovery secrets.
5. Keep rate limiting and webhook idempotency durable (Supabase/Queues), never process-local `Map`s.

---

## 4. Design & Copy Discipline

- Keep bot replies concise, plain, and calm. No generic AI assistant chatter, no em-dash spam, no unrequested emojis.
- If building UI later, follow `docs/design-system.md` (Warm Paper Light `#F9F8F6`, `impeccable`, Emil Kowalski motion restraint, Benji Taylor 3-7 string restraint).
