-- ============================================================================
-- again. Atomic Event-Idempotent Favorite RPC (Migration 003)
-- Mirrored in root schema.sql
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
