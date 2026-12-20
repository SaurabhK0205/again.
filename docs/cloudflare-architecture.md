# Cloudflare-First Architecture & Cost Model — again.

**Verification Date:** 2026-12-20  
**Official Sources:**
- Workers Pricing & Limits: https://developers.cloudflare.com/workers/platform/pricing/ and https://developers.cloudflare.com/workers/platform/limits/
- R2 Pricing & Limits: https://developers.cloudflare.com/r2/pricing/
- Queues Pricing & Limits: https://developers.cloudflare.com/queues/platform/pricing/ and https://developers.cloudflare.com/queues/platform/limits/
- Workflows Pricing: https://developers.cloudflare.com/workflows/build/pricing/
- D1 / DO / KV Pricing: https://developers.cloudflare.com/d1/platform/pricing/, https://developers.cloudflare.com/durable-objects/platform/pricing/, https://developers.cloudflare.com/kv/platform/pricing/

---

## 1. Cloudflare Service Evaluation

| Service | Purpose | Needed? | Free Tier & Key Limits | Paid Pricing ($5/mo base) | Complexity & Lock-in |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Cloudflare Workers** | HTTP webhook ingress, command routing, signed R2 playback proxy | **YES (Core)** | 100k req/day; **10ms CPU/req**; 128 MB RAM; 50 subrequests. | 10M req/mo + 30M CPU ms ($0.30/M req, $0.02/M CPU ms); **up to 5 min CPU**. | Low; standard Web APIs (Hono/TS). |
| **Cloudflare R2** | Private binary audio storage | **YES (Core)** | **10 GB/mo storage**, 1M Class A (write), 10M Class B (read), **$0 egress**. | $0.015/GB-mo; $4.50/M Class A; $0.36/M Class B; $0 egress. | Low; S3-compatible API + native Worker binding (low lock-in). |
| **Cloudflare Queues** | Durable async ingestion (download Meta media -> R2 -> Supabase -> DM confirm) | **YES (MVP)** | 10k ops/day on Free (note: production Queue consumers + >10ms CPU practically require Workers Paid). | 1M ops/mo included; $0.40/M extra ops; 128 KB max msg; 14-day retention. | Low; single Worker hosts HTTP + `queue()` consumer. Moderate lock-in (replaceable by Postgres `SKIP LOCKED`). |
| **Workers Static Assets** | Serve privacy policy, data deletion page, optional lightweight web companion | **LATER (P2)** | Unlimited static asset requests; 20k files; 25 MiB/file. | Included; 100k files. | Very low; bundled with Worker. |
| **Cloudflare Pages** | Standalone static site hosting | **NO** | Replaced by Workers Static Assets for unified deployment. | N/A | Avoids two-project split. |
| **Cloudflare Workflows** | Multi-step durable orchestration (sleep for hours/days) | **NO (Overkill)** | Available on Free/Paid; billed per Worker step. | Same as Workers requests/CPU. | Unnecessary when Queue + Supabase job table handles 1-step ingestion (<10s). |
| **Durable Objects** | Stateful per-entity actors / WebSockets | **NO (MVP)** | 100k req/day; 13k GB-s/day; 5 GB SQLite. | 1M req/mo; $0.15/M; $12.50/M GB-s. | Unnecessary; Supabase handles user/recording state. Useful only if edge rate-limiting is needed later. |
| **Workers Cron Triggers** | Reconcile missed Queue publishes & expired `webhook_events` leases (`*/1 * * * *`) | **YES (MVP)** | 3 Crons/Worker free. | 5 Crons/Worker; up to 15 min CPU. | Very low; closes webhook-to-queue dual-write gap. |
| **Workers KV** | Global eventually-consistent read cache | **NO** | 100k reads/day, 1k writes/day, 1 GB. | 10M reads/mo, 1M writes/mo. | Eventually consistent; unsuitable for user audio state or quota enforcement. |
| **Cloudflare D1** | Edge SQLite | **NO** | 5M reads/day, 100k writes/day, 5 GB. | 25B reads/mo, 50M writes/mo. | **Excluded:** Supabase PostgreSQL is the fixed database choice. |
| **Workers Analytics Engine** | Custom time-series telemetry | **OPTIONAL (P2)** | 100k writes/day, 10k queries/day. | 10M writes/mo (+$0.25/M). | Low; good for anonymized error/latency counts without logging PII. |
| **Cloudflare Access** | Zero Trust admin auth | **NO (MVP)** | 50 users free. | Per-seat. | Only needed if an internal admin UI is built later. |
| **Cloudflare Images / Stream** | Image/video transcoding & delivery | **NO** | Paid/limited. | Paid per image/minute. | **Unsuitable:** `again.` stores raw personal audio, not video/images. |

---

## 2. Hosting Architecture Options

- **Option A: Cloudflare Workers-First (Recommended):**
  - Single TypeScript Worker (`wrangler.jsonc`) handles: (1) `GET/POST /api/instagram/webhook`, (2) `queue()` consumer for async audio download -> validation -> SHA-256 -> R2 upload -> Supabase insert -> DM reply, and (3) `GET /media/:token` short-lived signed playback proxy for Meta Send API.
  - **Why:** Zero external servers, $0 egress from R2, <5ms webhook ack, native bindings.
- **Option B: Cloudflare Workers + External Compute (Rejected for MVP):**
  - Only justified if FFmpeg transcoding or Whisper STT were required. Since `again.` preserves original audio without AI processing, external compute adds cost ($7+/mo), latency, and ops overhead for zero benefit.
- **Option C: Workers + Workflows / Durable Objects (Rejected for MVP):**
  - Over-engineered for a single-shot 2-5 second media ingestion job. Queue + Supabase `ingestion_jobs` table is simpler, cheaper, and easier to debug.

---

## 3. Monthly Cost Model (100 / 1,000 / 10,000 Users)

### Explicit Assumptions
- **Audio profile:** Average voice note = 45 seconds, ~350 KB (`.m4a`/AAC @ ~64 kbps).
- **Usage per active user/month:** 8 saved voice notes/month (2.8 MB/mo new storage), 12 on-demand replays/month, 10 command messages (`recent`, `help`, `rename`).
- **Cumulative retention:** Assume average user has accumulated **6 months** of recordings (48 clips = ~16.8 MB/user).
- **Worker requests:** ~35 HTTP requests + ~8 Queue messages (24 Queue ops) per user/month.
- **Fair-use free-tier limit per user:** **250 MB** or **500 recordings** (~700 clips). At limit, new uploads are blocked with a clear message; existing recordings are never deleted.

| Resource | 100 Users | 1,000 Users | 10,000 Users |
| :--- | :--- | :--- | :--- |
| **Total R2 Storage (6-mo avg)** | 1.68 GB (Free <= 10 GB) -> **$0.00** | 16.8 GB (6.8 GB overage) -> **$0.10** | 168 GB (158 GB overage) -> **$2.37** |
| **R2 Operations (Class A/B)** | ~800 A / ~1.2k B -> **$0.00** | ~8k A / ~12k B -> **$0.00** | ~80k A / ~120k B -> **$0.00** (within 1M A / 10M B free) |
| **R2 Egress** | **$0.00** | **$0.00** | **$0.00** |
| **Cloudflare Workers** | 3.5k req/mo (Free, **caveat:** 10ms CPU limit) -> **$0-5.00** | 35k req/mo (Paid plan recommended for Queue + CPU) -> **$5.00** | 350k req/mo -> **$5.00** (within 10M included) |
| **Cloudflare Queues** | 2.4k ops/mo -> **$0.00** | 24k ops/mo -> **$0.00** | 240k ops/mo -> **$0.00** (within 1M included) |
| **Supabase PostgreSQL** | ~10 MB DB, <0.5 GB egress -> **Free ($0)** (no automated backups!) | ~50 MB DB, ~1 GB egress -> **Pro ($25.00)** recommended for **daily backups + no 7-day pause** | ~500 MB DB, ~5 GB egress -> **Pro ($25.00)** (watch 8 GB Pro DB / 50 GB egress) |
| **Domain Name (`.com` / `.app`)** | ~$1.00/mo amortized (~$12/yr) | ~$1.00/mo | ~$1.00/mo |
| **Monitoring (Sentry/BetterStack free or CF)** | **$0.00** | **$0.00** | **$0.00 - $10.00** |
| **Estimated Monthly Total** | **$1.00 - $6.00/mo** | **~$31.10/mo** | **~$33.37 - $43.37/mo** |

### Brutal Honesty on "Free Tier" Sustainability
1. **Cloudflare Free Tier CPU (10ms)** is too tight for reliably hashing/streaming multi-MB audio + crypto + HTTP calls. Budget **$5/mo (Workers Paid)** from production launch.
2. **Supabase Free Tier** has **no automated backups** and **pauses after 7 days of inactivity**. For a product whose entire promise is *"preserve meaningful voice notes"*, running production without automated backups is unacceptable. Budget **$25/mo (Supabase Pro)** as soon as real users trust the service with their recordings (or implement automated `pg_dump` backups to a separate encrypted bucket in the interim, though PITR on Pro is far safer).
3. Because `again.` has **no subscription, ads, or data-sale model initially**, ~$31/mo at 1,000 users (~$0.03/user/mo) is sustainable as a founder-funded passion project, but **cannot scale to 100,000+ users without optional supporter tiers or donations**.
