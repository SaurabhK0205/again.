-- ============================================================================
-- again. P2 Account Recovery Schema & Atomic RPCs (Migration 004)
-- Mirrored in root schema.sql
-- ============================================================================

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS recovery_lookup_id text UNIQUE,
  ADD COLUMN IF NOT EXISTS recovery_code_hash text,
  ADD COLUMN IF NOT EXISTS recovery_code_created_at timestamptz;

ALTER TABLE audit_events
  DROP CONSTRAINT IF EXISTS audit_events_action_check;

ALTER TABLE audit_events
  ADD CONSTRAINT audit_events_action_check
  CHECK (action IN ('save', 'replay', 'delete', 'delete_all', 'export', 'recovery_generated', 'recover'));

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
