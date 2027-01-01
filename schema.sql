-- ============================================================================
-- again. Initial Schema (Migration 001)
-- Mirrored in root schema.sql
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Users
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform text NOT NULL CHECK (platform IN ('instagram', 'whatsapp')),
  platform_user_id text NOT NULL,
  display_label text,
  next_recording_seq integer NOT NULL DEFAULT 1 CHECK (next_recording_seq >= 1),
  storage_used_bytes bigint NOT NULL DEFAULT 0 CHECK (storage_used_bytes >= 0),
  storage_quota_bytes bigint NOT NULL DEFAULT 262144000 CHECK (storage_quota_bytes > 0),
  recording_count integer NOT NULL DEFAULT 0 CHECK (recording_count >= 0),
  max_recordings integer NOT NULL DEFAULT 500 CHECK (max_recordings > 0),
  recovery_lookup_id text UNIQUE,
  recovery_code_hash text,
  recovery_code_created_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (platform, platform_user_id)
);

-- 2. Recordings
CREATE TABLE IF NOT EXISTS recordings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code text NOT NULL,
  source_mid text NOT NULL,
  orig_key text NOT NULL UNIQUE,
  replay_key text NOT NULL UNIQUE,
  content_sha256 text NOT NULL,
  orig_mime_type text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  replay_size_bytes bigint NOT NULL CHECK (replay_size_bytes > 0),
  duration_seconds integer,
  title text,
  person_label text,
  tags text[] NOT NULL DEFAULT '{}',
  is_favorite boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, code),
  UNIQUE (user_id, source_mid)
);

CREATE INDEX IF NOT EXISTS idx_recordings_user_created
  ON recordings (user_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_recordings_user_sha256
  ON recordings (user_id, content_sha256)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_recordings_user_person
  ON recordings (user_id, person_label)
  WHERE deleted_at IS NULL;

-- 3. Durable Webhook Events Inbox
CREATE TABLE IF NOT EXISTS webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key text NOT NULL UNIQUE,
  platform text NOT NULL CHECK (platform IN ('instagram', 'whatsapp')),
  platform_user_id text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('audio', 'command', 'ignored')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'failed_expired')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token uuid,
  lease_expires_at timestamptz,
  payload_meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_pending_lease
  ON webhook_events (status, lease_expires_at, created_at)
  WHERE status IN ('pending', 'processing');

-- 4. Audit Events (Privacy-safe: no audio, URLs, or secrets)
CREATE TABLE IF NOT EXISTS audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('save', 'replay', 'delete', 'delete_all', 'export', 'recovery_generated', 'recover')),
  recording_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_events_user_created
  ON audit_events (user_id, created_at DESC);

-- 5. Durable Rate Limiting Ledger
CREATE TABLE IF NOT EXISTS rate_limit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rate_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_key_created
  ON rate_limit_events (rate_key, created_at DESC);

-- 6. Durable Storage Deletion Queue (Backblaze B2 Cleanup Outbox)
CREATE TABLE IF NOT EXISTS storage_deletions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  orig_key text NOT NULL,
  replay_key text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- Row Level Security Lockdown (Service Role Only)
-- ============================================================================

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE recordings ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage_deletions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE users, recordings, webhook_events, audit_events, rate_limit_events, storage_deletions FROM anon, authenticated;

-- ============================================================================
-- Atomic RPCs
-- ============================================================================

CREATE OR REPLACE FUNCTION upsert_user(
  p_platform text,
  p_platform_user_id text
)
RETURNS users
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user users;
BEGIN
  INSERT INTO users (platform, platform_user_id)
  VALUES (p_platform, p_platform_user_id)
  ON CONFLICT (platform, platform_user_id)
  DO UPDATE SET updated_at = now()
  RETURNING * INTO v_user;

  RETURN v_user;
END;
$$;

CREATE OR REPLACE FUNCTION claim_webhook_event(
  p_event_id uuid,
  p_lease_seconds integer DEFAULT 120
)
RETURNS TABLE (claimed boolean, lease_token uuid, attempts integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_token uuid := gen_random_uuid();
  v_attempts integer;
BEGIN
  UPDATE webhook_events w
  SET status = 'processing',
      lease_token = v_token,
      lease_expires_at = now() + make_interval(secs => p_lease_seconds),
      attempts = w.attempts + 1,
      updated_at = now()
  WHERE w.id = p_event_id
    AND w.attempts < 5
    AND (
      w.status = 'pending'
      OR (w.status = 'processing' AND w.lease_expires_at < now())
    )
  RETURNING w.lease_token, w.attempts INTO v_token, v_attempts;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::uuid, 0;
  ELSE
    RETURN QUERY SELECT true, v_token, v_attempts;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION claim_pending_webhook_events(
  p_limit integer DEFAULT 20,
  p_lease_seconds integer DEFAULT 120
)
RETURNS SETOF webhook_events
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Mark events that exceeded max attempts as terminal failed and strip temporary mediaUrl
  UPDATE webhook_events
  SET status = 'failed',
      lease_token = NULL,
      lease_expires_at = NULL,
      payload_meta = payload_meta - 'mediaUrl',
      error_code = COALESCE(error_code, 'max_attempts_exceeded'),
      updated_at = now()
  WHERE status = 'processing'
    AND lease_expires_at < now()
    AND attempts >= 5;

  RETURN QUERY
  WITH picked AS (
    SELECT id
    FROM webhook_events
    WHERE attempts < 5
      AND (
        status = 'pending'
        OR (status = 'processing' AND lease_expires_at < now())
      )
    ORDER BY created_at ASC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE webhook_events w
  SET status = 'processing',
      lease_token = gen_random_uuid(),
      lease_expires_at = now() + make_interval(secs => p_lease_seconds),
      attempts = w.attempts + 1,
      updated_at = now()
  FROM picked
  WHERE w.id = picked.id
  RETURNING w.*;
END;
$$;

CREATE OR REPLACE FUNCTION complete_webhook_event(
  p_event_id uuid,
  p_lease_token uuid,
  p_status text,
  p_error_code text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE webhook_events
  SET status = p_status,
      lease_token = NULL,
      lease_expires_at = NULL,
      payload_meta = CASE
        WHEN p_status IN ('completed', 'failed', 'failed_expired') THEN payload_meta - 'mediaUrl'
        ELSE payload_meta
      END,
      error_code = p_error_code,
      updated_at = now()
  WHERE id = p_event_id
    AND status = 'processing'
    AND lease_token = p_lease_token;

  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION create_recording_atomic(
  p_user_id uuid,
  p_source_mid text,
  p_orig_key text,
  p_replay_key text,
  p_content_sha256 text,
  p_orig_mime_type text,
  p_mime_type text,
  p_size_bytes bigint,
  p_replay_size_bytes bigint
)
RETURNS TABLE (
  outcome text,
  recording_id uuid,
  code text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user users;
  v_existing recordings;
  v_code text;
  v_rec_id uuid;
  v_total_bytes bigint;
BEGIN
  SELECT * INTO v_user
  FROM users
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'user_not_found'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  -- Idempotency: same source_mid already saved
  SELECT * INTO v_existing
  FROM recordings
  WHERE user_id = p_user_id AND source_mid = p_source_mid
  LIMIT 1;

  IF FOUND THEN
    IF v_existing.deleted_at IS NOT NULL THEN
      RETURN QUERY SELECT 'duplicate_mid_deleted'::text, v_existing.id, v_existing.code;
    ELSE
      RETURN QUERY SELECT 'duplicate_mid'::text, v_existing.id, v_existing.code;
    END IF;
    RETURN;
  END IF;

  -- Dedupe: same SHA-256 already saved for this user (active)
  SELECT * INTO v_existing
  FROM recordings
  WHERE user_id = p_user_id AND content_sha256 = p_content_sha256 AND deleted_at IS NULL
  LIMIT 1;

  IF FOUND THEN
    RETURN QUERY SELECT 'duplicate_hash'::text, v_existing.id, v_existing.code;
    RETURN;
  END IF;

  v_total_bytes := p_size_bytes + CASE WHEN p_replay_key <> p_orig_key THEN p_replay_size_bytes ELSE 0 END;

  IF v_user.recording_count >= v_user.max_recordings THEN
    RETURN QUERY SELECT 'quota_exceeded_count'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  IF (v_user.storage_used_bytes + v_total_bytes) > v_user.storage_quota_bytes THEN
    RETURN QUERY SELECT 'quota_exceeded_bytes'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;

  v_code := 'AG-' || lpad(v_user.next_recording_seq::text, GREATEST(4, length(v_user.next_recording_seq::text)), '0');

  INSERT INTO recordings (
    user_id, code, source_mid, orig_key, replay_key, content_sha256,
    orig_mime_type, mime_type, size_bytes, replay_size_bytes
  )
  VALUES (
    p_user_id, v_code, p_source_mid, p_orig_key, p_replay_key, p_content_sha256,
    p_orig_mime_type, p_mime_type, p_size_bytes, p_replay_size_bytes
  )
  RETURNING id INTO v_rec_id;

  UPDATE users
  SET next_recording_seq = next_recording_seq + 1,
      recording_count = recording_count + 1,
      storage_used_bytes = storage_used_bytes + v_total_bytes,
      updated_at = now()
  WHERE id = p_user_id;

  INSERT INTO audit_events (user_id, action, recording_code)
  VALUES (p_user_id, 'save', v_code);

  RETURN QUERY SELECT 'created'::text, v_rec_id, v_code;
END;
$$;

CREATE OR REPLACE FUNCTION delete_recording_atomic(
  p_user_id uuid,
  p_code text
)
RETURNS TABLE (
  deleted boolean,
  orig_key text,
  replay_key text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rec recordings;
  v_total_bytes bigint;
BEGIN
  SELECT * INTO v_rec
  FROM recordings
  WHERE user_id = p_user_id AND upper(code) = upper(p_code) AND deleted_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::text, NULL::text;
    RETURN;
  END IF;

  UPDATE recordings
  SET deleted_at = now(),
      updated_at = now()
  WHERE id = v_rec.id;

  v_total_bytes := v_rec.size_bytes + CASE WHEN v_rec.replay_key <> v_rec.orig_key THEN v_rec.replay_size_bytes ELSE 0 END;

  UPDATE users
  SET recording_count = GREATEST(0, recording_count - 1),
      storage_used_bytes = GREATEST(0, storage_used_bytes - v_total_bytes),
      updated_at = now()
  WHERE id = p_user_id;

  INSERT INTO storage_deletions (orig_key, replay_key)
  VALUES (v_rec.orig_key, v_rec.replay_key);

  INSERT INTO audit_events (user_id, action, recording_code)
  VALUES (p_user_id, 'delete', v_rec.code);

  RETURN QUERY SELECT true, v_rec.orig_key, v_rec.replay_key;
END;
$$;

CREATE OR REPLACE FUNCTION delete_all_recordings_atomic(
  p_user_id uuid,
  p_before_ts timestamptz
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer := 0;
BEGIN
  WITH target AS (
    UPDATE recordings
    SET deleted_at = now(),
        updated_at = now()
    WHERE user_id = p_user_id
      AND deleted_at IS NULL
      AND created_at <= p_before_ts
    RETURNING id, orig_key, replay_key, size_bytes, replay_size_bytes
  ),
  enqueued AS (
    INSERT INTO storage_deletions (orig_key, replay_key)
    SELECT orig_key, replay_key FROM target
  ),
  totals AS (
    SELECT
      count(*)::integer AS cnt,
      COALESCE(sum(size_bytes + CASE WHEN replay_key <> orig_key THEN replay_size_bytes ELSE 0 END), 0)::bigint AS bytes
    FROM target
  )
  UPDATE users u
  SET recording_count = GREATEST(0, u.recording_count - t.cnt),
      storage_used_bytes = GREATEST(0, u.storage_used_bytes - t.bytes),
      updated_at = now()
  FROM totals t
  WHERE u.id = p_user_id
  RETURNING t.cnt INTO v_count;

  INSERT INTO audit_events (user_id, action, recording_code)
  VALUES (p_user_id, 'delete_all', NULL);

  RETURN COALESCE(v_count, 0);
END;
$$;

CREATE OR REPLACE FUNCTION check_rate_limit(
  p_rate_key text,
  p_window_seconds integer,
  p_max_requests integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_rate_key));

  DELETE FROM rate_limit_events
  WHERE rate_key = p_rate_key
    AND created_at < now() - make_interval(secs => p_window_seconds);

  SELECT count(*)::integer INTO v_count
  FROM rate_limit_events
  WHERE rate_key = p_rate_key
    AND created_at >= now() - make_interval(secs => p_window_seconds);

  IF v_count >= p_max_requests THEN
    RETURN false;
  END IF;

  INSERT INTO rate_limit_events (rate_key) VALUES (p_rate_key);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION
  upsert_user(text, text),
  claim_webhook_event(uuid, integer),
  claim_pending_webhook_events(integer, integer),
  complete_webhook_event(uuid, uuid, text, text),
  create_recording_atomic(uuid, text, text, text, text, text, text, bigint, bigint),
  delete_recording_atomic(uuid, text),
  delete_all_recordings_atomic(uuid, timestamptz),
  check_rate_limit(text, integer, integer)
FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- P1 Atomic Organization & Search RPCs (Migration 002)
-- ============================================================================

CREATE OR REPLACE FUNCTION toggle_favorite_atomic(
  p_user_id uuid,
  p_code text
)
RETURNS TABLE (
  found boolean,
  is_favorite boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_fav boolean;
BEGIN
  UPDATE recordings r
  SET is_favorite = NOT r.is_favorite,
      updated_at = now()
  WHERE r.user_id = p_user_id
    AND upper(r.code) = upper(btrim(p_code))
    AND r.deleted_at IS NULL
  RETURNING r.is_favorite INTO v_fav;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false;
  ELSE
    RETURN QUERY SELECT true, v_fav;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION find_recordings_by_label(
  p_user_id uuid,
  p_label text,
  p_limit integer DEFAULT 10
)
RETURNS SETOF recordings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pattern text;
BEGIN
  v_pattern := '%' || replace(replace(replace(btrim(p_label), '\', '\\'), '%', '\%'), '_', '\_') || '%';

  RETURN QUERY
  SELECT *
  FROM recordings r
  WHERE r.user_id = p_user_id
    AND r.deleted_at IS NULL
    AND (
      r.person_label ILIKE v_pattern ESCAPE '\'
      OR r.title ILIKE v_pattern ESCAPE '\'
    )
  ORDER BY r.created_at DESC
  LIMIT GREATEST(1, LEAST(p_limit, 50));
END;
$$;

CREATE OR REPLACE FUNCTION search_recordings(
  p_user_id uuid,
  p_term text,
  p_limit integer DEFAULT 10
)
RETURNS SETOF recordings
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pattern text;
BEGIN
  v_pattern := '%' || replace(replace(replace(btrim(p_term), '\', '\\'), '%', '\%'), '_', '\_') || '%';

  RETURN QUERY
  SELECT *
  FROM recordings r
  WHERE r.user_id = p_user_id
    AND r.deleted_at IS NULL
    AND (
      r.person_label ILIKE v_pattern ESCAPE '\'
      OR r.title ILIKE v_pattern ESCAPE '\'
      OR r.code ILIKE v_pattern ESCAPE '\'
    )
  ORDER BY r.created_at DESC
  LIMIT GREATEST(1, LEAST(p_limit, 50));
END;
$$;

REVOKE ALL ON FUNCTION
  toggle_favorite_atomic(uuid, text),
  find_recordings_by_label(uuid, text, integer),
  search_recordings(uuid, text, integer)
FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- Atomic Event-Idempotent Favorite RPC (Migration 003)
-- ============================================================================

CREATE OR REPLACE FUNCTION toggle_favorite_event_atomic(
  p_event_id uuid,
  p_user_id uuid,
  p_code text
)
RETURNS TABLE (
  found boolean,
  is_favorite boolean,
  display_target text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_meta jsonb;
  v_code text;
  v_label text;
  v_title text;
  v_fav boolean;
  v_display text;
BEGIN
  IF p_event_id IS NOT NULL THEN
    SELECT payload_meta INTO v_meta
    FROM webhook_events
    WHERE id = p_event_id
    FOR UPDATE;

    IF v_meta IS NOT NULL AND (v_meta ? 'favoriteOutcome') THEN
      RETURN QUERY SELECT
        true,
        (v_meta->>'favoriteOutcome')::boolean,
        COALESCE(v_meta->>'favoriteCode', upper(btrim(p_code)));
      RETURN;
    END IF;
  END IF;

  UPDATE recordings r
  SET is_favorite = NOT r.is_favorite,
      updated_at = now()
  WHERE r.user_id = p_user_id
    AND upper(r.code) = upper(btrim(p_code))
    AND r.deleted_at IS NULL
  RETURNING r.code, r.person_label, r.title, r.is_favorite
  INTO v_code, v_label, v_title, v_fav;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, false, NULL::text;
    RETURN;
  END IF;

  v_display := CASE
    WHEN COALESCE(NULLIF(btrim(v_label), ''), NULLIF(btrim(v_title), '')) IS NOT NULL
      THEN COALESCE(NULLIF(btrim(v_label), ''), NULLIF(btrim(v_title), '')) || ' (' || v_code || ')'
    ELSE v_code
  END;

  IF p_event_id IS NOT NULL THEN
    UPDATE webhook_events
    SET payload_meta = COALESCE(payload_meta, '{}'::jsonb) || jsonb_build_object(
          'favoriteOutcome', v_fav,
          'favoriteCode', v_display
        ),
        updated_at = now()
    WHERE id = p_event_id;
  END IF;

  RETURN QUERY SELECT true, v_fav, v_display;
END;
$$;

REVOKE ALL ON FUNCTION
  toggle_favorite_event_atomic(uuid, uuid, text)
FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- P2 Account Recovery Atomic RPCs (Migration 004)
-- ============================================================================

CREATE OR REPLACE FUNCTION set_recovery_code_atomic(
  p_user_id uuid,
  p_lookup_id text,
  p_hash text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE users
  SET recovery_lookup_id = p_lookup_id,
      recovery_code_hash = p_hash,
      recovery_code_created_at = now(),
      updated_at = now()
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  INSERT INTO audit_events (user_id, action, recording_code)
  VALUES (p_user_id, 'recovery_generated', NULL);

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION recover_account_atomic(
  p_new_user_id uuid,
  p_new_platform text,
  p_new_platform_user_id text,
  p_lookup_id text,
  p_expected_hash text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old_user users;
  v_new_has_recordings boolean;
BEGIN
  SELECT * INTO v_old_user
  FROM users
  WHERE recovery_lookup_id = p_lookup_id
  FOR UPDATE;

  IF NOT FOUND OR v_old_user.recovery_code_hash IS DISTINCT FROM p_expected_hash THEN
    RETURN 'invalid_code';
  END IF;

  IF v_old_user.id = p_new_user_id THEN
    RETURN 'same_account';
  END IF;

  IF p_new_user_id IS NOT NULL THEN
    PERFORM 1 FROM users WHERE id = p_new_user_id FOR UPDATE;
    SELECT EXISTS (
      SELECT 1 FROM recordings WHERE user_id = p_new_user_id AND deleted_at IS NULL
    ) INTO v_new_has_recordings;

    IF v_new_has_recordings THEN
      RETURN 'target_not_empty';
    END IF;

    DELETE FROM users WHERE id = p_new_user_id;
  END IF;

  UPDATE users
  SET platform = p_new_platform,
      platform_user_id = p_new_platform_user_id,
      recovery_lookup_id = NULL,
      recovery_code_hash = NULL,
      recovery_code_created_at = NULL,
      updated_at = now()
  WHERE id = v_old_user.id;

  INSERT INTO audit_events (user_id, action, recording_code)
  VALUES (v_old_user.id, 'recover', NULL);

  RETURN 'recovered';
END;
$$;

REVOKE ALL ON FUNCTION
  set_recovery_code_atomic(uuid, text, text),
  recover_account_atomic(uuid, text, text, text, text)
FROM PUBLIC, anon, authenticated;
