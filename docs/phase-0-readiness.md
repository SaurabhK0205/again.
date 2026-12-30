# Phase 0 Readiness & Architecture Review — again.

**Review Date:** 2026-12-20  
**Decision:** **READY WITH CONDITIONS** (Architecture is validated and sound; execution is **BLOCKED** on user-owned external prerequisites: Meta App, IG Professional account, domain, and cloud provisioning approvals).

---

## 1. Architecture Issues Resolved in This Review

1. **Webhook-to-Queue Dual-Write & Race Conditions (`docs/failure-recovery.md`):** Resolved by adopting **Persist-First + Optimistic Queue Publish + 1-Minute Cron Reconciliation** with separate `publish_lease_expires_at`, `FOR UPDATE SKIP LOCKED` claims, and fenced `lease_token` completions (`complete_webhook_event`).
2. **Audio Streaming, Hashing & Memory (`docs/media-security.md`):** Resolved by lowering initial cap to **16 MB**, using `crypto.DigestStream('SHA-256')` + `FixedLengthStream` via `tee()` when `Content-Length` is known, and a bounded 16 MB buffer fallback when `Content-Length` is missing/mismatched (runtime edge cases marked pending `vitest-pool-workers` verification).
3. **Replay-Token & Range Security (`docs/media-security.md`):** Resolved by path-scoped `/media/r/:token` (`v1.<kid>.<payload>.<sig>`, 120s TTL), live Supabase `deleted_at IS NULL` check on every request, explicit `(10039)` -> `416` Range handling, `Cache-Control: private, no-store`, and `/media/r/[REDACTED]` log scrubbing.
4. **Mixed Cost Scenarios (`docs/cost-model.md`):** Separated into Scenario A (Local Dev: `$0/mo`), Scenario B (Private Testing: `$0–$5/mo` with explicit no-backup caveat), and Scenario C (Production Launch: `~$31/mo` fixed floor with Workers Paid + Supabase Pro).

---

## 2. Phase 0 Test Matrix

| Test | Expected result | Evidence required | Status |
| :--- | :--- | :--- | :--- |
| Webhook signature | Invalid signatures rejected (`401`) | `vitest` / `curl` test output | **Pending** |
| Webhook persistence | Event persisted before acknowledgement (`200`) | Supabase `webhook_events` row evidence | **Pending** |
| Queue publication failure | Event recovered by Cron reconciliation | Recovery test output | **Pending** |
| Duplicate webhook | No duplicate recording | Database `UNIQUE` / test evidence | **Pending** |
| Audio validation | Invalid media / >16 MB rejected | Test output | **Pending** |
| B2 upload | Original bytes preserved | SHA-256 & byte-size verification (`2026-12-30`: `again-staging-01`) | **Passed** |
| Replay authorization | Unauthorized / expired / wrong-user rejected | Test output (`401`/`403`/`404`) | **Pending** |
| Deletion | Recording no longer playable immediately | `/media/r/:token` returns `404` post-delete | **Pending** |
| Forwarded voice note | Usable audio attachment received | Real Instagram DM forward test (`2026-12-29`: `200 OK`, `23,445 B`, `ogg`) | **Passed** |
| Direct voice note | Usable audio attachment received | Real Instagram DM direct test (`2026-12-29`: `200 OK`, `29,028 B`, `mp4/m4a`) | **Passed** |
| Outbound replay | Recipient can play audio in IG DM | Real Instagram Send API test (`2026-12-30`: `200 OK` on `.m4a` & `.ogg`→`.m4a` compatibility copy from Backblaze B2) | **Passed** |

---

## 3. Remaining Blockers

1. **Supabase Project:** Not yet provisioned (blocks P0 `webhook_events` and `recordings` persistence; current spike uses Backblaze B2 metadata markers).
2. **Production Instagram Handle & Meta App Review:** Staging `@again.staging` + `again.` Meta App are active in Development mode; public launch requires Meta App Review (`instagram_manage_messages`) and a production domain.
