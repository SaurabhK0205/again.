# AGENTS.md — again.

Operational instructions for AI coding agents working in `again.`.

---

## 1. Product & Engineering Invariants

- **Product Identity:** `again.` is a calm, privacy-first voice-note preservation bot (Instagram Messaging MVP). Never add AI transcription, speaker identification, summaries, ads, or behavioral tracking.
- **Project Independence:** `again.` is completely independent of `reeler` and `found_iphone4s`. Never share databases, R2 buckets, Workers, or secrets with them.
- **Architecture:** Node.js (v24+) TypeScript (Hono) + Backblaze B2 (S3-compatible private audio storage) + Supabase PostgreSQL (`@supabase/supabase-js` over HTTPS + `FOR UPDATE SKIP LOCKED` durable job inbox).
- **Schema Sync:** Every database change must update `supabase/migrations/`, `schema.sql`, and TypeScript types in the same PR.

---

## 2. Branching, PRs & Verification

- **Protected Branches:** Never commit or push directly to `main` or `staging`.
- **Workflow:** Branch from `staging` (`feat/*`, `fix/*`, `chore/*`, `docs/*`) -> PR to `staging` -> verify on staging -> promotion PR from `staging` to `main`.
- **Strict AI Review & Zero-Unresolved-Comments Merge Gate:**
  - Every PR must pass **all** CI checks (`ci`, `CodeQL`, `nemotron_review`, `pr_agent`) and **CodeRabbit** (`.coderabbit.yaml`) before merging.
  - **Never merge** with any unresolved AI or human review comment, requested change, or failing check.
  - If any AI reviewer (CodeRabbit, Nemotron, or PR-Agent) comments or requests changes: fix every finding, push the fix, **wait for the AI reviewers to re-run and pass on the updated head commit**, and verify zero unresolved threads remain. Repeat until clean before merging.
- **Verification Before Completion (GRAVITAS):**
  - Ground before mutating: read target files, callers, and tests first.
  - Report only observed command/test results. Never fabricate passes or hide unverified platform behavior.
  - Required checks (once code exists): `npm run lint`, `npm run typecheck`, `npm test`, `npm audit --audit-level=high`.

---

## 3. Security Rules (Fail Closed)

1. Verify `X-Hub-Signature-256` against raw request bytes on every `POST` webhook; fail closed in all non-local environments.
2. Never expose `SUPABASE_SERVICE_ROLE_KEY`, `META_APP_SECRET`, or R2 credentials to clients or logs.
3. Never use permanent public bucket URLs. Serve audio only via path-scoped, short-lived (120s) HMAC-signed server proxy tokens (`/media/r/:token`, never query-string tokens) after verifying `user_id` ownership and `deleted_at IS NULL` in Supabase.
4. Never log audio bytes, temporary Meta media URLs, `/media/r/:token` values, tokens, or recovery secrets.
5. Keep rate limiting and webhook idempotency durable in Supabase PostgreSQL, never process-local `Map`s.

---

## 4. Design & Copy Discipline

- Keep bot replies concise, plain, and calm. No generic AI assistant chatter, no em-dash spam, no unrequested emojis.
- If building UI later, follow `docs/design-system.md` (Warm Paper Light `#F9F8F6`, `impeccable`, Emil Kowalski motion restraint, Benji Taylor 3-7 string restraint).
