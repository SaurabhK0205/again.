# CLAUDE.md — again.

Canonical project rules for `again.`.

---

## Project Overview

- **Name:** `again.` — *Some voices deserve another listen.*
- **Stack:** Cloudflare Workers (TypeScript + Hono), Cloudflare Queues, Cloudflare R2, Supabase PostgreSQL (`@supabase/supabase-js` over HTTPS).
- **Status:** Phase 0 architecture review complete (`docs/phase-0-readiness.md`). Do not provision cloud resources, initialize Git, or write full application code without explicit user approval.

---

## Mandatory Engineering Rules

1. **No Direct Pushes to `main` or `staging`:** All changes go through topic branches and Pull Requests.
2. **Commit Identity & No Co-Authorship:** All commits must use repo-local Git identity `saurabhk0205 <saurabhk0205@gmail.com>` (never work/global Git credentials). **Never add `Co-authored-by` trailers** to any commit.
3. **No Secrets in Git:** Keep `.env`, `.dev.vars`, and tokens out of version control. Use `wrangler secret` for staging/production.
4. **Strict Layering:**
   - `src/channels/instagram/` — Meta webhook & Send API adapters only.
   - `src/services/` — Domain logic (ingestion, commands, quota, replay, deletion).
   - `src/db/` — Supabase client & RPC/query repository (no `.from()`/`rpc()` calls in route handlers).
   - `src/utils/` — Pure helpers (magic-byte validation, hashing, logging redaction).
5. **No Dual-Store Drift:** Do not build a complex `InMemoryStore` clone of PostgreSQL RPCs. Test SQL/RPCs against real PostgreSQL in CI.
6. **No Unnecessary Dependencies:** Prefer Web Standards (`fetch`, `crypto.subtle`, `ReadableStream`) over heavy Node polyfills.
7. **Fair-Use & Privacy:** Never silently delete user recordings on quota limit; never claim "zero-knowledge" while the server can read audio; never add STT/AI features.
8. **Honest Documentation:** Keep `docs/` synchronized with implementation. Mark unverified external platform behavior explicitly until tested live.
