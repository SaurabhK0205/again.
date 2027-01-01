# CLAUDE.md — again.

Canonical project rules for `again.`.

---

## Project Overview

- **Name:** `again.` — *Some voices deserve another listen.*
- **Stack:** Node.js (v24+) TypeScript + Hono, Backblaze B2 (S3-compatible private bucket), Supabase PostgreSQL (`@supabase/supabase-js` over HTTPS).
- **Status:** Phase 0 ingestion verified live (`2026-12-29`); architecture updated off Cloudflare Workers/R2 (`docs/phase-0-readiness.md`). Do not provision production resources or write full application code without explicit user approval.

---

## Mandatory Engineering Rules

1. **No Direct Pushes to `main` or `staging`:** All changes go through topic branches and Pull Requests.
2. **Commit Identity & No Co-Authorship:** All commits must use repo-local Git identity `saurabhk0205 <saurabhk0205@gmail.com>` (never work/global Git credentials). **Never add `Co-authored-by` trailers** to any commit.
3. **Strict AI Review & Zero-Unresolved-Comments Merge Gate:** Never merge any PR until all CI checks (`ci`, `CodeQL`, `nemotron_review`, `pr_agent`) and **CodeRabbit** pass with **zero unresolved comments**. If any AI reviewer flags an issue, fix it, push, and wait for the AI reviewer to re-run and pass on the new commit—repeat until all reviewers pass cleanly before merging.
4. **No Secrets in Git:** Keep `.env`, `.dev.vars`, and tokens out of version control. Use host environment secrets for staging/production.
5. **Strict Layering:**
   - `src/channels/instagram/` — Meta webhook & Send API adapters only.
   - `src/services/` — Domain logic (ingestion, commands, quota, replay, deletion).
   - `src/db/` — Supabase client & RPC/query repository (no `.from()`/`rpc()` calls in route handlers).
   - `src/utils/` — Pure helpers (magic-byte validation, hashing, logging redaction).
6. **No Dual-Store Drift:** Do not build a complex `InMemoryStore` clone of PostgreSQL RPCs. Test SQL/RPCs against real PostgreSQL in CI.
7. **No Unnecessary Dependencies:** Prefer Web Standards (`fetch`, `crypto.subtle`, `ReadableStream`) over heavy Node polyfills.
8. **Fair-Use & Privacy:** Never silently delete user recordings on quota limit; never claim "zero-knowledge" while the server can read audio; never add STT/AI features.
9. **Honest Documentation:** Keep `docs/` synchronized with implementation. Mark unverified external platform behavior explicitly until tested live.
