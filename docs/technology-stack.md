# Technology Stack & Backend Decision — again.

**Verification Date:** 2026-12-20  
**Recommendation:** **Cloudflare Workers-native TypeScript (no Express/Fastify)** + **Cloudflare Queues** + **Cloudflare R2** + **Supabase PostgreSQL (`@supabase/supabase-js` over HTTPS)**.

---

## 1. FastAPI (Python) vs. Node.js / TypeScript Comparison

| Dimension | FastAPI + Python (on Workers / Pyodide) | FastAPI + Python (External Compute e.g. Render/Fly) | Workers-Native TypeScript (Recommended) |
| :--- | :--- | :--- | :--- |
| **Runtime Compatibility** | Runs via Pyodide (Wasm) + `workers.asgi`; 128 MB RAM & 64 MiB bundle limit; no C-extensions without Wasm wheels; cold starts of hundreds of ms. | Full CPython compatibility, but requires managing a separate container/VM outside Cloudflare. | Native V8 isolate; <5ms cold starts; 0 external servers; full Web Standards (`fetch`, `Request`, `Response`, `WebCrypto`, `Streams`). |
| **Cloudflare Integration** | Partial; Python bindings exist for R2/KV/Queues, but ecosystem & typing lag JS/TS. | None natively; must call R2 via S3 HTTP and cannot bind directly to Queues/Workers. | First-class native bindings (`env.AUDIO_BUCKET`, `env.INGEST_QUEUE`, `wrangler` types). |
| **Media Handling** | Memory-tight (128 MB includes Pyodide + FastAPI + audio buffer). | Easy with `httpx` + `boto3`, but incurs egress/latency hops to R2. | Streaming `Response.body` directly into `R2Bucket.put()` with minimal memory footprint. |
| **Webhook Support** | Works via `workers.asgi`, adds ASGI translation overhead. | Standard FastAPI routes, but slower cold starts on free/hobby containers. | Direct `fetch(request, env, ctx)` handler; Web Crypto `crypto.subtle` HMAC-SHA256 verification. |
| **Database Connectivity** | `psycopg2` fails (no raw Linux sockets); must use HTTP/PostgREST or Hyperdrive. | Direct Postgres or `supabase-py`. | `@supabase/supabase-js` over HTTPS (PostgREST) — stateless, zero TCP pool exhaustion. |
| **Background Jobs** | Requires Cloudflare Queues or external Celery/RQ worker. | Requires Redis/Postgres worker + separate worker process. | Native Cloudflare Queues consumer in the same Worker project. |
| **Testing** | `pytest` + Wasm parity gaps if running on Pyodide. | `pytest` (excellent), requires Docker/local Postgres. | `vitest` + `@cloudflare/vitest-pool-workers` (runs inside real `workerd` runtime) + real Postgres CI tests. |
| **Developer Experience** | Friction between local CPython and Pyodide Wasm behavior. | Familiar, but splits infra across Cloudflare + external host. | Single language (TS), single deploy (`wrangler deploy`), matches Reeler TS experience. |
| **Deployment Complexity** | Medium (Pyodide bundling quirks). | High (2 platforms: Cloudflare + Render/Fly + secrets sync). | Low (single Worker deployment, `wrangler.jsonc` environments). |
| **Operational Costs** | Workers Paid ($5/mo) for Queue/CPU. | Workers ($0-5/mo) + External Compute ($7+/mo for always-on). | **$0/mo** dev/staging; **$5/mo** Workers Paid when Queue/CPU scale requires it. |
| **Long-term Maintainability** | Risky due to Pyodide runtime constraints. | Good, but unnecessary two-platform split. | High: minimal dependencies, strict TypeScript, zero server OS maintenance. |

---

## 2. Why Workers-Native TypeScript (Without Express/Fastify)

1. **No External Compute Needed:** `again.` does **not** transcode audio, run FFmpeg, or run Whisper/AI. Validating headers (magic bytes for `.m4a`/`.mp4`/`.aac`/`.wav`/`.ogg`), checking file size (<= 16 MB initial cap), computing SHA-256 (`crypto.DigestStream` / `crypto.subtle.digest`), streaming to R2, and querying Supabase over HTTPS are all native V8/WebCrypto operations.
2. **Avoid Framework Bloat:** Express (`node:http` compatibility layer) adds unnecessary abstraction inside a Cloudflare Worker. Either a tiny zero-dependency URL/method router (`URLPattern` / `switch` on `pathname`) or **Hono** (~14 KB, Web-Standard `Request`/`Response` native, zero Node polyfills) is ideal.
   - **Recommendation:** **Hono** (or a minimal typed router) for clean middleware composition (HMAC verification, request ID, error boundary) with near-zero overhead.
3. **Avoid Hybrid Architectures:** Keeping API ingress, Queue consumer, and R2 media proxy in one TypeScript Worker codebase avoids cross-cloud latency, duplicate secret management, and container cold-start/sleep issues.

---

## 3. Tooling & Quality Stack (Pre-Approved Standards)

- **Language:** TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`).
- **Linting & Formatting:** ESLint (`typescript-eslint`) + Prettier.
- **Testing:**
  - Unit & Worker runtime tests: `vitest` + `@cloudflare/vitest-pool-workers` (tests R2 bindings, Queue producers/consumers, HMAC verification in `workerd`).
  - Database concurrency tests: Real PostgreSQL (`postgres:16-alpine` in GitHub Actions) for `FOR UPDATE SKIP LOCKED` / sequential ID allocation / atomic quota checks.
- **Security:** `npm audit --audit-level=high`, CodeQL, `X-Hub-Signature-256` fail-closed verification, secret redaction in logs.
