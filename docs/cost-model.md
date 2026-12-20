# Cost Model & Sustainability Analysis — again.

**Verification Date:** 2026-12-20  
**Official Pricing Sources:**
- Cloudflare Workers & Queues: https://developers.cloudflare.com/workers/platform/pricing/, https://developers.cloudflare.com/queues/platform/pricing/
- Cloudflare R2: https://developers.cloudflare.com/r2/pricing/
- Supabase Plans: https://supabase.com/pricing

---

## 1. Explicit Baseline Assumptions (Projections)

- **Average voice note:** 45 seconds, ~350 KB (`.m4a`/AAC @ ~64 kbps).
- **Monthly activity per user:** 8 saves/mo (2.8 MB/mo), 12 replays/mo, 10 command messages.
- **Average retention:** 6 months accumulated = 48 clips (~16.8 MB/user).
- **Fair-use free-tier cap:** 250 MB or 500 recordings per user (non-destructive rejection when full).
- **Worker requests per user/mo:** ~35 HTTP requests + ~8 Queue messages (24 Queue ops).

---

## 2. Scenario A: Local Development

- **Setup:** `wrangler dev` (local `workerd` + local R2/Queue emulation), local Supabase CLI (`supabase start` in Docker) or dedicated dev project, **no production credentials**, **no real user recordings**.
- **Monthly Fixed Cost:** **$0.00**
- **Monthly Variable Cost:** **$0.00**
- **Total:** **$0.00/mo**

---

## 3. Scenario B: Private Testing (Phase 0 Spike & Closed Alpha)

- **Setup:** Up to 10–25 trusted testers, capped at 50 clips/tester (<500 MB total R2), Cloudflare Workers Free (or Paid $5/mo if 16 MB audio CPU exceeds 10ms), Supabase Free ($0).
- **Explicit Limitations:**
  - Supabase Free has **no automated backups** and **pauses after 7 days of inactivity**.
  - **No public user onboarding**; testers are explicitly warned data is ephemeral during alpha.
- **Monthly Fixed Cost:** $0.00 (Free) to $5.00 (Workers Paid for 5-min CPU).
- **Monthly Variable Cost:** $0.00 (within 10 GB R2 free, 1M/10M R2 ops, 10k Queue ops/day, 500 MB Supabase DB).
- **Total:** **$0.00 – $5.00/mo** (+ ~$1/mo amortized domain if custom domain used).

---

## 4. Scenario C: Production-Ready Launch

Production requires **Workers Paid ($5/mo)** for reliable >10ms CPU + 14-day Queue retention and **Supabase Pro ($25/mo)** for automated daily backups + no 7-day inactivity pause.

### Fixed Monthly Costs (Verified Pricing)
- **Cloudflare Workers Paid:** **$5.00/mo** (includes 10M req, 30M CPU ms, 1M Queue ops).
- **Supabase Pro:** **$25.00/mo** (includes 8 GB DB, 250 GB egress, daily backups; PITR is an add-on if needed later).
- **Domain Name:** **~$1.00/mo** (~$12/yr amortized).
- **Monitoring:** **$0.00/mo** (Workers Analytics Engine free allowance + free-tier uptime ping).
- **Total Fixed Base:** **$31.00/mo**

### Variable Costs & Projections at Scale

| Dimension | 100 Users | 1,000 Users | 10,000 Users |
| :--- | :--- | :--- | :--- |
| **R2 Storage (16.8 MB/user)** | 1.68 GB (Free <= 10 GB) -> **$0.00** | 16.8 GB (6.8 GB @ $0.015) -> **$0.10** | 168 GB (158 GB @ $0.015) -> **$2.37** |
| **R2 Class A / B Ops** | 800 A / 1.2k B -> **$0.00** | 8k A / 12k B -> **$0.00** | 80k A / 120k B -> **$0.00** |
| **R2 Egress** | **$0.00** | **$0.00** | **$0.00** |
| **Workers & Queues Overages** | 3.5k req / 2.4k ops -> **$0.00** | 35k req / 24k ops -> **$0.00** | 350k req / 240k ops -> **$0.00** |
| **Supabase DB & Egress** | ~10 MB / <0.5 GB -> **$0.00** | ~50 MB / ~1 GB -> **$0.00** | ~500 MB / ~5 GB -> **$0.00** |
| **Support / Ops / Alerts** | $0.00 (founder) | $0.00 (founder) | $0.00 – $10.00 (optional Sentry/logs) |
| **Total Monthly Cost** | **$31.00/mo** | **$31.10/mo** | **$33.37 – $43.37/mo** |

### Sustainability Conclusion
- Production-ready `again.` is **never free**—its minimum responsible floor is **~$31/mo** because personal audio preservation cannot ethically run without database backups.
- At 10,000 active users, cost is ~$0.003–$0.004/user/month, which is highly efficient, but still requires fair-use quotas (250 MB/user) and eventual optional supporter tiers if user count grows further.
