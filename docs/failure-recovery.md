# Failure Recovery & Durable Job Processing — again.

**Last Updated:** 2026-12-29  
**Scope:** Concurrency-safe webhook persistence, PostgreSQL `FOR UPDATE SKIP LOCKED` draining, and fenced leases (no Cloudflare Queues or Redis required).

---

## 1. Architecture: Single-Store Durable Inbox in Supabase PostgreSQL (Planned P0)

> **Phase 0 Spike Note:** `src/node-spike.ts` currently processes webhooks synchronously using Backblaze B2 `spike/processed/{midHash}.json` idempotency markers; the Supabase `webhook_events` table and `FOR UPDATE SKIP LOCKED` RPCs below are **planned for P0**.

By dropping Cloudflare Queues and running a Node.js + Hono server, **there is no webhook-to-queue dual-write problem**. Supabase PostgreSQL `webhook_events` is the single source of truth:

1. **Ingress (`POST /api/instagram/webhook`):**
   - Verify `X-Hub-Signature-256` against raw bytes (`401` fail closed).
   - Insert `webhook_events` (`event_key = 'instagram:' + mid`, `status = 'pending'`).
   - Duplicate `event_key` returns `200 OK` idempotently; DB failure returns `503` so Meta retries.
   - Return `200 EVENT_RECEIVED` and wake the in-process async drainer (`drainWebhookInbox()`).
2. **Claiming & Fencing (`claim_webhook_event` RPC):**
   - Uses `FOR UPDATE SKIP LOCKED` to claim `status = 'pending'` OR expired `status = 'processing' AND lease_expires_at < now()` (when `attempts < 5`).
   - Generates a fresh UUID `lease_token`, sets `lease_expires_at = now() + interval '120 seconds'`, and increments `attempts`.
3. **Fenced Completion (`complete_webhook_event` RPC):**
   - Updates `status = 'completed' | 'failed_expired' | 'failed'` only `WHERE id = p_event_id AND status = 'processing' AND lease_token = p_lease_token`.
   - Stale workers that stall past 120s cannot overwrite newer claims.
4. **Restart & Crash Recovery:**
   - On server startup and on a lightweight periodic sweep (every 60s), `drainWebhookInbox()` claims any `pending` or expired-lease `processing` rows (`attempts < 5`) and marks `attempts >= 5` with expired leases as terminal `failed`.
   - If Backblaze B2 upload succeeded but Supabase `create_recording_atomic` failed permanently, compensating cleanup deletes the orphaned B2 object by deterministic key.
