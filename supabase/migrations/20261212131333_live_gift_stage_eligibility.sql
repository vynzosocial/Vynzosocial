DO $$
BEGIN
  LOCK TABLE public.live_sessions IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.live_sessions WHERE is_active IS TRUE) THEN
    RAISE EXCEPTION 'End all active livestreams before enabling stage-only gifts';
  END IF;
END;
$$;

CREATE TABLE private.live_gift_stage_guests (
  session_id uuid NOT NULL REFERENCES public.live_sessions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (session_id, user_id)
);

ALTER TABLE private.live_gift_stage_guests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.live_gift_stage_guests FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.sync_live_gift_stage(p_session_id uuid, p_guest_ids uuid[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_host uuid;
BEGIN
  IF (SELECT auth.uid()) IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  SELECT host_id INTO v_host FROM public.live_sessions
    WHERE id = p_session_id AND is_active IS TRUE FOR UPDATE;
  IF NOT FOUND OR v_host IS DISTINCT FROM (SELECT auth.uid()) THEN
    RAISE EXCEPTION 'Only the live host can update the stage';
  END IF;
  IF p_guest_ids IS NULL OR cardinality(p_guest_ids) > 11
    OR array_position(p_guest_ids, NULL) IS NOT NULL OR v_host = ANY(p_guest_ids)
    OR cardinality(p_guest_ids) <> (SELECT count(DISTINCT id) FROM unnest(p_guest_ids) AS id) THEN
    RAISE EXCEPTION 'Invalid stage guests';
  END IF;
  DELETE FROM private.live_gift_stage_guests WHERE session_id = p_session_id;
  INSERT INTO private.live_gift_stage_guests(session_id, user_id, expires_at)
    SELECT p_session_id, id, clock_timestamp() + interval '60 seconds'
    FROM unnest(p_guest_ids) AS id;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_live_gift_stage(uuid, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_live_gift_stage(uuid, uuid[]) TO authenticated;

ALTER FUNCTION public.send_live_gift(uuid, uuid, uuid, text) SET SCHEMA private;
REVOKE ALL ON FUNCTION private.send_live_gift(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.send_live_gift(p_id uuid, p_session_id uuid, p_receiver_id uuid, p_gift_id text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_sender uuid := auth.uid();
  v_host uuid;
BEGIN
  IF v_sender IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.live_gift_transactions WHERE id = p_id) THEN
    RETURN private.send_live_gift(p_id, p_session_id, p_receiver_id, p_gift_id);
  END IF;
  SELECT host_id INTO v_host FROM public.live_sessions
    WHERE id = p_session_id AND is_active IS TRUE FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Livestream unavailable'; END IF;
  IF v_sender <> v_host AND NOT EXISTS (
    SELECT 1 FROM private.live_gift_stage_guests
    WHERE session_id = p_session_id AND user_id = v_sender AND expires_at > clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'Only people on stage can send gifts';
  END IF;
  IF p_receiver_id IS DISTINCT FROM v_host AND NOT EXISTS (
    SELECT 1 FROM private.live_gift_stage_guests
    WHERE session_id = p_session_id AND user_id = p_receiver_id AND expires_at > clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'Only people on stage can receive gifts';
  END IF;
  RETURN private.send_live_gift(p_id, p_session_id, p_receiver_id, p_gift_id);
END;
$$;

REVOKE ALL ON FUNCTION public.send_live_gift(uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_live_gift(uuid, uuid, uuid, text) TO authenticated;