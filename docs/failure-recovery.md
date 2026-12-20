# Failure Recovery & Concurrency-Safe Queue Reconciliation — again.

**Last Updated:** 2026-12-20  
**Scope:** Resolving the webhook-to-queue dual-write failure mode, Cron/Queue race conditions, fenced processing leases, and dead-letter handling without Durable Objects or Redis.

---

## 1. The Dual-Write & Reconciliation Race Conditions

Because Supabase PostgreSQL and Cloudflare Queues do **not** share a distributed transaction, we use **Persist-First + Optimistic Queue Publish + Cron Reconciliation**. A naive Cron reconciler introduces three race conditions:
1. **Simultaneous Cron runs** querying the same `pending` row and publishing duplicate Queue messages.
2. **Cron vs. active consumer race:** Cron reads a `pending` row just before Consumer A claims it, then Cron republishes it while Consumer A is actively processing.
3. **Stale worker overwrite:** Consumer A stalls past its 120s lease, Consumer B reclaims and completes the event, and then Consumer A wakes up and overwrites `status = 'completed'` or `'failed'`.

---

## 2. Concurrency-Safe State Machine & Fenced Leases

All transitions are enforced in PostgreSQL via `SECURITY DEFINER` RPCs using `FOR UPDATE SKIP LOCKED` and a per-claim UUID **`lease_token`** (fencing token).

### States (`webhook_events.status`)
- `pending` — Persisted; awaiting Queue consumer claim.
- `processing` — Actively claimed by a consumer holding `lease_token` until `lease_expires_at`.
- `completed` — Terminal success (audio saved + DB updated + DM confirmed, or command handled).
- `failed_expired` — Terminal failure (Meta temporary media URL expired before download).
- `failed` — Terminal failure (exceeded `max_attempts = 5` or unrecoverable validation/DLQ error).

### Separate Publish Lease vs. Processing Lease
- **Publish lease (`publish_lease_expires_at`):** Used **only** by the 1-minute Cron Trigger (`claim_stale_webhook_publishes` RPC) so simultaneous Cron runs never double-publish the same row, and Cron never touches rows already claimed (`status = 'processing'` with unexpired `lease_expires_at`).
- **Processing lease (`lease_token`, `lease_expires_at`):** Used **only** by Queue consumers (`claim_webhook_event` RPC).

### Exact RPC Logic (Pseudocode)

```sql
-- 1. Queue Consumer Claim (Fenced)
CREATE FUNCTION claim_webhook_event(p_event_id uuid, p_lease_seconds int DEFAULT 120)
RETURNS TABLE (claimed boolean, lease_token uuid, attempts int) AS $$
DECLARE
  v_token uuid := gen_random_uuid();
  v_attempts int;
BEGIN
  UPDATE webhook_events
  SET status = 'processing',
      lease_token = v_token,
      lease_expires_at = now() + make_interval(secs => p_lease_seconds),
      attempts = webhook_events.attempts + 1,
      updated_at = now()
  WHERE id = p_event_id
    AND attempts < 5
    AND (
      status = 'pending'
      OR (status = 'processing' AND lease_expires_at < now())
    )
  RETURNING webhook_events.attempts INTO v_attempts;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::uuid, 0;
  ELSE
    RETURN QUERY SELECT true, v_token, v_attempts;
  END IF;
END;
$$ LANGUAGE plpgsql;

-- 2. Fenced Completion (Prevents stale workers from overwriting newer claims)
CREATE FUNCTION complete_webhook_event(p_event_id uuid, p_lease_token uuid, p_status text)
RETURNS boolean AS $$
BEGIN
  UPDATE webhook_events
  SET status = p_status,
      lease_token = NULL,
      lease_expires_at = NULL,
      updated_at = now()
  WHERE id = p_event_id
    AND status = 'processing'
    AND lease_token = p_lease_token;
  RETURN FOUND;
END;
$$ LANGUAGE plpgsql;

-- 3. Cron Reconciliation (Protected against simultaneous Cron runs via SKIP LOCKED + publish lease)
CREATE FUNCTION claim_events_for_reconciliation(p_limit int DEFAULT 50)
RETURNS TABLE (event_id uuid) AS $$
BEGIN
  -- First, mark events that exceeded max attempts as terminal 'failed'
  UPDATE webhook_events
  SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, updated_at = now()
  WHERE status = 'processing' AND lease_expires_at < now() AND attempts >= 5;

  -- Claim pending/expired-lease events for Queue republish
  RETURN QUERY
  WITH picked AS (
    SELECT id FROM webhook_events
    WHERE (
      (status = 'pending' AND queue_published_at IS NULL AND created_at < now() - interval '30 seconds')
      OR (status = 'processing' AND lease_expires_at < now() AND attempts < 5)
    )
    AND (publish_lease_expires_at IS NULL OR publish_lease_expires_at < now())
    ORDER BY created_at ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE webhook_events w
  SET status = 'pending',
      lease_token = NULL,
      lease_expires_at = NULL,
      publish_lease_expires_at = now() + interval '30 seconds',
      updated_at = now()
  FROM picked
  WHERE w.id = picked.id
  RETURNING w.id;
END;
$$ LANGUAGE plpgsql;
```

---

## 3. End-to-End Flow & Race Resolution

1. **Webhook Ingress:** Verifies `X-Hub-Signature-256` -> inserts `webhook_events` (`status = 'pending'`, `queue_published_at = NULL`) -> optimistically calls `env.INGEST_QUEUE.send({ eventId })` and sets `queue_published_at = now()` -> returns `200 OK` (returns `503` only if initial DB insert fails).
2. **Duplicate Queue Message While Consumer A Is Processing:** Consumer B calls `claim_webhook_event(eventId)`. Because `status = 'processing'` and `lease_expires_at > now()`, it returns `claimed = false`. Consumer B acks the duplicate message immediately as a safe no-op.
3. **Consumer A Crashes Mid-Processing:** `lease_expires_at` expires after 120s. Cron (`*/1 * * * *`) runs `claim_events_for_reconciliation()`, resets `status = 'pending'`, and republishes `{ eventId }`.
4. **Consumer A Stalls >120s and Wakes Up Late:** Consumer B already reclaimed with a new `lease_token`. Consumer A's `complete_webhook_event(eventId, oldToken)` matches 0 rows and is safely ignored.
5. **Dead-Letter Queue (`ingest-audio-dlq`):** Messages failing Queue retries land in DLQ; consumer logs sanitized `{ eventId, attempts, errorCode }` (never payloads/URLs/tokens) and marks `status = 'failed'`.
