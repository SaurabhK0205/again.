# Technology Stack & Backend Decision — again.

**Updated:** 2026-12-29  
**Recommendation:** **Node.js (v24+) + TypeScript + Hono** + **Backblaze B2 (S3-compatible)** + **Supabase PostgreSQL (`@supabase/supabase-js` over HTTPS)**.

---

## 1. Why Cloudflare Workers / R2 Was Dropped

- Cloudflare R2 requires a payment card on file even for its 10 GB free tier.
- `again.` is a personal-circle product (founder + friends), not a high-scale viral SaaS.
- Moving to **Node.js + TypeScript + Hono** with **Backblaze B2** (10 GB free forever, **no credit card required**, full S3-compatible API) eliminates card-gated infrastructure and removes edge-runtime limits (128 MB RAM, 10ms Free CPU, `FixedLengthStream` quirks).

---

## 2. Node.js + TypeScript (Hono) vs. FastAPI (Python)

| Dimension | FastAPI + Python | Node.js + TypeScript (Hono) (Recommended) |
| :--- | :--- | :--- |
| **Runtime & Memory** | Standard CPython; comfortable memory on any container/VPS. | Node.js v24+ native `--experimental-strip-types` or `tsc`; low memory footprint, fast startup. |
| **Media & S3 Integration** | `httpx` + `boto3`. | Native `fetch` + `node:crypto` streaming SHA-256 (`crypto.createHash`) + `@aws-sdk/client-s3` (or `aws4fetch`) for Backblaze B2. |
| **Database Connectivity** | `supabase-py` or `asyncpg`. | `@supabase/supabase-js` over HTTPS (matches Reeler patterns). |
| **Background Jobs** | Requires Celery/RQ or DB polling. | Single-process async worker draining Supabase `webhook_events` via `FOR UPDATE SKIP LOCKED` (no Redis/Queues needed). |
| **Testing & DX** | `pytest`. | `vitest` + real PostgreSQL concurrency tests; matches existing TypeScript/Node.js experience in Reeler. |

---

## 3. Tooling & Quality Stack

- **Runtime:** Node.js `>=24.0.0`, TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`).
- **Framework:** Hono (lightweight, standard Web `Request`/`Response` APIs, portable across Node/Render/Fly/self-hosted).
- **Linting & Formatting:** ESLint (`typescript-eslint`) + Prettier.
- **Testing:** `vitest` (active for unit tests); real PostgreSQL (`postgres:16-alpine` in GitHub Actions) for atomic RPC/lease concurrency tests is **planned for P0** (not yet active in CI).
- **Security:** `npm audit --audit-level=high`, CodeQL, `X-Hub-Signature-256` fail-closed verification, secret redaction in logs.
