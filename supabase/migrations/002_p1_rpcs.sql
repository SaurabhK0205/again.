-- ============================================================================
-- again. P1 Atomic Organization & Search RPCs (Migration 002)
-- Mirrored in root schema.sql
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
