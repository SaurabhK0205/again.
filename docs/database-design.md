# Database Design & Supabase Integration — again.

**Fixed Database Choice:** Supabase PostgreSQL  
**Last Updated:** 2026-12-20

---

## 1. Connectivity Strategy from Cloudflare Workers

| Pattern | Verdict | Rationale |
| :--- | :--- | :--- |
| **`@supabase/supabase-js` (PostgREST over HTTPS)** | **RECOMMENDED (MVP)** | Stateless HTTP requests; zero TCP connection pool exhaustion at the edge; native support for RPCs (`supabase.rpc(...)`) for atomic transactions; works on Workers Free & Paid without Hyperdrive. Wrap `fetch` with `AbortSignal.timeout(15_000)` (learned from Reeler's `boundedSupabaseFetch`). |
| **Direct TCP `pg` / `postgres.js`** | **AVOID** | Short-lived edge isolates exhaust PostgreSQL connection limits rapidly. |
| **Cloudflare Hyperdrive + Supavisor** | **DEFERRED (Optional P2)** | Useful only if raw SQL/ORM latency becomes a bottleneck; unnecessary for simple CRUD + RPCs. |

### Supabase Auth Evaluation
- **Not required for MVP.** The MVP is strictly bot-first on Instagram (`instagram_sender_id` / IGSID is the primary principal).
- Introducing Supabase Auth (email/password or OAuth) in P0 adds friction to a zero-onboarding DM bot. If a web companion is added post-MVP, short-lived single-use DM-delivered tokens or Supabase Auth custom claims can be layered cleanly.

---

## 2. Core PostgreSQL Schema (Draft)

All schema changes must live in `supabase/migrations/` and stay synchronized with `schema.sql`.

### Tables

1. **`users`**
   - `id` (`uuid`, PK, `gen_random_uuid()`)
   - `platform` (`text`, `NOT NULL`, check `platform IN ('instagram', 'whatsapp')`)
   - `platform_user_id` (`text`, `NOT NULL`) — e.g. Instagram IGSID
   - `display_label` (`text`, nullable)
   - `next_recording_seq` (`integer`, `NOT NULL`, `DEFAULT 1`) — atomic counter for `AG-0001`
   - `storage_used_bytes` (`bigint`, `NOT NULL`, `DEFAULT 0`)
   - `storage_quota_bytes` (`bigint`, `NOT NULL`, `DEFAULT 262144000`) — 250 MB fair-use default
   - `recording_count` (`integer`, `NOT NULL`, `DEFAULT 0`)
   - `max_recordings` (`integer`, `NOT NULL`, `DEFAULT 500`)
   - `created_at`, `updated_at` (`timestamptz`)
   - **Constraint:** `UNIQUE (platform, platform_user_id)`

2. **`recordings`**
   - `id` (`uuid`, PK, `gen_random_uuid()`)
   - `user_id` (`uuid`, FK -> `users.id` `ON DELETE CASCADE`)
   - `code` (`text`, `NOT NULL`) — e.g. `AG-0001`
   - `source_mid` (`text`, `NOT NULL`) — Meta message ID for idempotency
   - `r2_key` (`text`, `NOT NULL`, `UNIQUE`)
   - `content_sha256` (`text`, `NOT NULL`)
   - `mime_type` (`text`, `NOT NULL`)
   - `size_bytes` (`bigint`, `NOT NULL`)
   - `duration_seconds` (`integer`, nullable)
   - `title` (`text`, nullable) — user-assigned via `rename`
   - `person_label` (`text`, nullable) — user-assigned (e.g. `Mom`), never AI-inferred
   - `tags` (`text[]`, `NOT NULL`, `DEFAULT '{}'`)
   - `is_favorite` (`boolean`, `NOT NULL`, `DEFAULT false`)
   - `deleted_at` (`timestamptz`, nullable) — soft-mark during R2 purge, then hard-delete
   - `created_at`, `updated_at` (`timestamptz`)
   - **Constraints:** `UNIQUE (user_id, code)`, `UNIQUE (user_id, source_mid)`
   - **Indexes:** `(user_id, created_at DESC)`, `(user_id, person_label)`, `(user_id, content_sha256)`

3. **`webhook_events`** (Durable Inbox, Fencing & Reconciliation)
   - `id` (`uuid`, PK, `gen_random_uuid()`)
   - `event_key` (`text`, `NOT NULL`, `UNIQUE`) — `instagram:{mid}`
   - `platform` (`text`, `NOT NULL`)
   - `platform_user_id` (`text`, `NOT NULL`)
   - `event_type` (`text`, `NOT NULL`) — `'audio' | 'command' | 'ignored'`
   - `status` (`text`, `NOT NULL`, `DEFAULT 'pending'`) — `'pending' | 'processing' | 'completed' | 'failed' | 'failed_expired'`
   - `attempts` (`integer`, `NOT NULL`, `DEFAULT 0`)
   - `queue_published_at` (`timestamptz`, nullable) — set on optimistic Queue publish
   - `publish_lease_expires_at` (`timestamptz`, nullable) — prevents simultaneous Cron runs from double-publishing
   - `lease_token` (`uuid`, nullable) — fencing token set by `claim_webhook_event` RPC
   - `lease_expires_at` (`timestamptz`, nullable) — processing lease expiry (default 120s)
   - `payload_meta` (`jsonb`, `NOT NULL`, `DEFAULT '{}'`) — sanitized metadata (never store secrets or signed URLs long-term)
   - `error_code` (`text`, nullable)
   - `created_at`, `updated_at` (`timestamptz`)

4. **`audit_events`** (Minimal, privacy-safe operational log)
   - `id` (`uuid`, PK), `user_id` (`uuid`), `action` (`text`: `'save' | 'replay' | 'delete' | 'delete_all' | 'export'`), `recording_code` (`text`), `created_at` (`timestamptz`).

---

## 3. Security, RLS & Concurrency

- **Row Level Security (RLS):** Enable `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` on all tables and revoke all privileges from `anon` and `authenticated` roles (mirroring Reeler migrations `015`/`017`).
- **Service-Role Boundary:** Only the Cloudflare Worker holds `SUPABASE_SERVICE_ROLE_KEY` (via `wrangler secret`). Never expose it to any client.
- **Explicit Ownership Enforcement:** Because the service role bypasses RLS, every RPC and query **must** take `p_user_id` (or `p_platform_user_id`) and filter by `user_id = p_user_id` in SQL.
- **Atomic Operations via PostgreSQL RPCs:**
  - `create_recording_atomic(...)`: Locks `users` row (`SELECT ... FOR UPDATE`), checks `storage_used_bytes + size_bytes <= storage_quota_bytes` and `recording_count < max_recordings`, increments `next_recording_seq`, formats `AG-XXXX`, inserts `recordings`, and updates counters in one transaction.
  - `delete_recording_atomic(p_user_id, p_code)`: Verifies ownership, deletes row (or marks pending purge), decrements `storage_used_bytes` and `recording_count` atomically.

---

## 4. Backups, Recovery & Deletion Guarantees

- **Supabase Free vs. Pro:** Supabase Free has **no automated backups**. Production launch with real user data requires **Supabase Pro ($25/mo)** for daily automated backups + Point-in-Time Recovery (PITR), or an interim automated encrypted `pg_dump` job.
- **Deletion Guarantees:**
  - `delete AG-0001` / `delete all`: Deletes R2 object(s) first (idempotent `AUDIO_BUCKET.delete(key)`), then removes Supabase metadata.
  - **Backup Deletion Caveat:** Deleted records/objects are removed immediately from primary R2 and primary PostgreSQL. Historical database backups age out naturally per backup retention window (e.g., 7 days on Pro). Document this honestly in the Privacy Policy.
