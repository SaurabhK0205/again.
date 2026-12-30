# Cost Model & Sustainability Analysis — again.

**Updated:** 2026-12-29  
**Target Scale:** Personal circle (founder + friends) with cardless-first infrastructure.

---

## 1. Scenario A: Local Development / Private Circle (Cardless)

- **Compute:** Node.js + TypeScript + Hono (self-hosted / free-tier Node host / local with tunnel) — **$0.00/mo**
- **Audio Storage:** **Backblaze B2** — **10 GB free forever** (no credit card required; holds ~29,000 voice notes at ~350 KB avg), free egress up to 3× stored volume (1 GB/day unbilled). — **$0.00/mo**
- **Database:** **Supabase Free** (500 MB DB, 5 GB egress; caveat: **no automated backups** and pauses after 7 days of inactivity unless kept active by bot traffic or periodic ping). — **$0.00/mo**
- **Total:** **$0.00/mo**

---

## 2. Scenario B: Public / Backup-Backed Production

If `again.` is ever opened beyond a small circle of friends:
- **Supabase Pro ($25/mo):** Required for automated daily backups and no 7-day inactivity pause.
- **Managed Node Host ($5–$7/mo):** Always-on container (e.g. Render Starter / Fly.io / VPS) so webhooks don't hit free-tier sleep delays.
- **Backblaze B2:** $0.00 up to 10 GB, then ~$0.006/GB-mo.
- **Domain:** ~$1.00/mo (~$12/yr).
- **Total Production Floor:** **~$31–$33/mo**.
