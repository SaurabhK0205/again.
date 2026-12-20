# Engineering Reconnaissance — again.

**Verification Date:** 2026-12-20  
**Scope:** Read-only inspection of sibling local repositories (`reeler`, `found_iphone4s`), original concept document (`voice_vault_concept.md`), local Cloudflare CLI, and installed design skills.

---

## 1. Environment & CLI Findings (Verified)

| Item | Status | Evidence |
| :--- | :--- | :--- |
| Workspace Directory | Exists, empty | `again.` project root |
| `wrangler` (via `npx`) | Installed (`4.176.0`) | `npx wrangler` (`wrangler` not on global `$PATH`) |
| `cf` CLI | Not installed | `which cf` returned not found |
| Cloudflare Auth | Authenticated (OAuth) | `npx wrangler whoami` shows an active OAuth session with Workers, KV, D1, Pages, Queues, Secrets Store, R2/Account scopes (credentials stored locally in Wrangler config; not read or printed). |
| Node.js / npm | Installed | `node`, `npm` on `$PATH` |

---

## 2. Reeler Findings

### 2.1 Architecture & Stack
- **Runtime:** Node.js `>=24.0.0` executing TypeScript directly via `--experimental-strip-types` (zero build step).
- **Framework:** Express `^4.21.2`, `express-rate-limit` `^8.7.6`, `@supabase/supabase-js` `^2.48.1`.
- **Layering:** Strict inward dependency flow (`src/api/` -> `src/services/` -> `src/db/` -> `src/utils/`), enforced by `AGENTS.md` and `CLAUDE.md`.
- **Hosting:** Render (`render.yaml`, `Dockerfile`) + optional standalone Cloudflare Worker.

### 2.2 Existing Reeler Cloudflare Worker (`docs/metadata-relay-worker.js`)
- **Purpose:** Stateless HTTPS OpenGraph HTML metadata relay (369 lines) used when Render datacenter IPs hit Instagram login walls. Does **not** fetch, proxy, or stream binary audio/video media.
- **Entry & Routing:** Single `export default { async fetch(request, env) }`, `GET`-only, `?url=<instagram_url>`.
- **Config & Bindings:** **No `wrangler.toml` or `wrangler.jsonc`** in repo. **Zero Cloudflare bindings** (no R2, KV, D1, Queues, or DO).
- **Security & Validation:**
  - Constant-time Bearer token check (`constantTimeEqual` against `env.RELAY_TOKEN`, failing closed with `503` if unset).
  - Strict SSRF allowlist (`isAllowedInstagramUrl`): `https:` only, `hostname === 'www.instagram.com'`, regex path `/^\/(?:reel|p)\/([A-Za-z0-9_-]{5,32})\/?$/`, manual redirect loop (`redirect: 'manual'`, `MAX_REDIRECT_HOPS = 3`) re-validating every hop.
  - Bounded streaming read (`readBoundedText` via `response.body.getReader()`, capped at `1_500_000` bytes) and explicit `upstream.body?.cancel()` on unused/non-OK responses.
  - `Cache-Control: no-store`.
- **Hedged Upstream Requests:** `resolveWithHedgedCrawlers` fires primary crawler immediately and hedges secondary crawler after `2500ms` within a `7200ms` shared deadline, aborting losing `AbortController`s cleanly.
- **Limitations to Avoid:** No `wrangler.jsonc`, no automated Worker deployment/rollback, no Worker-side unit tests, duplicated HTML parsing logic from `src/services/reelMetadataResolver.ts`, and no structured Worker logging.

### 2.3 Main Backend & Database Patterns
- **Persist-Before-200 Webhooks:** `POST /api/instagram/webhook` verifies `X-Hub-Signature-256` against `req.rawBody`, persists to `webhook_events` (`event_key` unique), then returns `200 EVENT_RECEIVED` (or `503` on DB failure).
- **PostgreSQL Concurrency (`supabase/migrations/018` & `019`):** `FOR UPDATE SKIP LOCKED` lease claims (`claim_pending_webhook_events`, `claim_due_reminder`), `pg_advisory_xact_lock` for OTP issuance/rollback (`issuance_id`-scoped), monotonic token revocation (`GREATEST`), and ledger-based rate limiting.
- **Real-DB CI Testing:** `tests/pgConcurrency.test.ts` runs concurrent `psql` transactions against `postgres:16-alpine` in `.github/workflows/ci.yml`.
- **Limitations to Avoid:** Maintaining a full `InMemoryStore` mirror of Postgres semantics in `src/db/repository.ts` (high drift risk); process-local `Map`s for rate limiting/idempotency; 3-second `setInterval` polling loops (`src/services/reminderWorker.ts`); monolithic service files (`metaInstagramBotService.ts` at 3,170 lines).

---

## 3. found_iphone4s Findings

- **Architecture:** Native Objective-C/C iOS 6.1.3 app (`PhysicalAgent/`) + Python 3.15 host controller + Cloudflare Edge Worker (`cloudflare-edge/src/index.js` with `wrangler.toml`, `TarsSession` Durable Object with SQLite migration `v1`, KV `TARS_STATE`, `[env.staging]`).
- **Engineering Practices:**
  - Strict input validation (`PACommandValidator.m`, `normalizeTarsAction`, `rejectEmDashes`).
  - Explicit `wrangler.toml` with `[env.staging]` and unit tests (`tests/test_cloudflare_edge.mjs` using `node:test` + `registerHooks` to mock `cloudflare:workers`).
  - Security hygiene: strict host key checking, regex-validated remote paths, fail-closed auth (`isSessionAuthorized`), bounded payload sizes.
  - Zero-em-dash / anti-AI-slop enforcement in code, prompts, and docs.

---

## 4. Common Engineering Standards Across Both Projects

1. **Staging-First Branch & PR Workflow:** Protected `main` and `staging` branches; topic branches (`feat/*`, `fix/*`, `chore/*`, `ci/*`) -> PR to `staging` -> verify -> promotion PR to `main`.
2. **Automated AI & Security Gates:** `.github/workflows/ai-code-review.yml` (with fork gatekeeper requiring `safe-to-test`), `pr-agent.yml`, CodeRabbit (`.coderabbit.yaml`), and CodeQL.
3. **Fail-Closed Security:** No secrets in git, constant-time secret comparison, strict schema/allowlist validation, bounded network timeouts.
4. **Synchronized Docs & Instructions:** `AGENTS.md`, `CLAUDE.md`, `DESIGN.md`, and `PRODUCT.md`.

---

## 5. Original Concept (`voice_vault_concept.md`) Assessment

- **Valuable Ideas:** Core emotional purpose ("hear the voice, not read it"); intentional omission of STT/transcription; persist-before-200 webhook inbox; R2 zero-egress storage; honest 24h-window handling without abusing `HUMAN_AGENT` tags; one-tap `Delete my data`.
- **Incorrect Assumptions / Outdated Ideas:**
  - *Dual-channel v1:* Concept pitched Instagram + WhatsApp together in Phase 1; revised scope properly defers WhatsApp to post-MVP.
  - *"Zero-Knowledge" claim:* Concept used "Zero-Knowledge / Privacy Controls" alongside a 4-digit PIN and server-side R2 storage. Because the server handles unencrypted/server-readable audio for ingestion and bot replay, claiming "zero-knowledge" is technically inaccurate and must be dropped.
  - *4-digit PIN gate:* Weak against brute-force and unnecessary when tied to messaging identity + proper auth.
  - *Daily reminders & `wavesurfer.js` waveform PWA in MVP:* Over-scopes MVP and collides with Meta's 24h window. Deferred to post-MVP.
  - *Express on Render vs. Workers:* Concept assumed Express/Render as a default alongside Workers; for `again.`, Workers-native TypeScript eliminates external container hosting.

---

## 6. Design Skills & Reference Findings

- **Installed & Inspected:**
  - `impeccable` (`~/.agents/skills/impeccable/SKILL.md`): Surface modes (`Operate`, `Read`, `Persuade`, `Experience`), anti-slop calibration, craft floor.
  - `emil-design-eng` (`~/.agents/skills/emil-design-eng/SKILL.md`): Animation frequency table (never animate 100+/day actions), custom `ease-out` curves, `<300ms` UI transitions, `scale(0.97)` on `:active`, never animate from `scale(0)`.
  - `stageshow` (`benjitaylor-skills/stageshow/SKILL.md` by Benji Taylor): Restraint (3-7 real strings per view), no boxed/flat/wireframe filler, every motion has a cause.
  - `gravitas` (`~/.agents/skills/gravitas/SKILL.md`): Evidence-backed verification, ground before mutating, stay in scope, say what you can't verify.
- **Missing Reference:** `getdesgin.md` (and `getdesign.md`) was **not found** locally. Both `reeler` and `found_iphone4s` use `DESIGN.md`.

---

## 7. Gaps to Address in `again.`

1. **Managed Cloudflare Deployment:** Unlike Reeler's unmanaged `metadata-relay-worker.js`, `again.` must have `wrangler.jsonc` with `[env.staging]` and `[env.production]`, CI typecheck/test/deploy, and Worker-side structured logging.
2. **No Dual-Store Drift:** Avoid Reeler's `InMemoryStore` mirror of Postgres; test against real Postgres or clean repository interfaces.
3. **Durable Rate Limiting & Idempotency:** Do not use process-local `Map`s in Workers; use Supabase Postgres / Cloudflare Queues / Durable Objects as appropriate.
4. **Live Meta Verification:** Instagram forwarded voice-note webhook behavior must be verified against a real Meta App + IG Business/Creator account before building downstream features.
