BEGIN;

INSERT INTO public.users(id, username) VALUES
  ('00000000-0000-4000-8000-000000000101', 'stage_host'),
  ('00000000-0000-4000-8000-000000000102', 'stage_guest'),
  ('00000000-0000-4000-8000-000000000103', 'stage_viewer');
INSERT INTO public.live_sessions(id, host_id) VALUES
  ('00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000101');

SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000101', true);
SET LOCAL ROLE authenticated;
SELECT public.live_gift_wallet(NULL);
DO $$
BEGIN
  BEGIN
    PERFORM public.send_live_gift('00000000-0000-4000-8000-000000000120',
      '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000103', 'rose');
    RAISE EXCEPTION 'A viewer received a gift';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Only people on stage can receive gifts' THEN RAISE; END IF;
  END;
END;
$$;
SELECT public.sync_live_gift_stage('00000000-0000-4000-8000-000000000110',
  ARRAY['00000000-0000-4000-8000-000000000102'::uuid]);
SELECT public.send_live_gift('00000000-0000-4000-8000-000000000121',
  '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000102', 'rose');

SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000103', true);
SELECT public.live_gift_wallet(NULL);
DO $$
BEGIN
  BEGIN
    PERFORM public.sync_live_gift_stage('00000000-0000-4000-8000-000000000110',
      ARRAY['00000000-0000-4000-8000-000000000103'::uuid]);
    RAISE EXCEPTION 'Viewer changed the stage';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Only the live host can update the stage' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.send_live_gift('00000000-0000-4000-8000-000000000122',
      '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000101', 'rose');
    RAISE EXCEPTION 'Viewer sent a gift';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Only people on stage can send gifts' THEN RAISE; END IF;
  END;
END;
$$;

SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000102', true);
SELECT public.live_gift_wallet(NULL);
SELECT public.send_live_gift('00000000-0000-4000-8000-000000000123',
  '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000101', 'rose');

RESET ROLE;
UPDATE private.live_gift_stage_guests SET expires_at = clock_timestamp() - interval '1 second'
  WHERE session_id = '00000000-0000-4000-8000-000000000110';
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM public.send_live_gift('00000000-0000-4000-8000-000000000126',
      '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000101', 'rose');
    RAISE EXCEPTION 'Expired stage membership sent a gift';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Only people on stage can send gifts' THEN RAISE; END IF;
  END;
END;
$$;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000101', true);
SELECT public.sync_live_gift_stage('00000000-0000-4000-8000-000000000110', ARRAY[]::uuid[]);
SELECT public.send_live_gift('00000000-0000-4000-8000-000000000121',
  '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000102', 'rose');
DO $$
BEGIN
  BEGIN
    PERFORM public.send_live_gift('00000000-0000-4000-8000-000000000124',
      '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000102', 'rose');
    RAISE EXCEPTION 'Removed guest received a gift';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Only people on stage can receive gifts' THEN RAISE; END IF;
  END;
END;
$$;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000102', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.send_live_gift('00000000-0000-4000-8000-000000000125',
      '00000000-0000-4000-8000-000000000110', '00000000-0000-4000-8000-000000000101', 'rose');
    RAISE EXCEPTION 'Removed guest sent a gift';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Only people on stage can send gifts' THEN RAISE; END IF;
  END;
END;
$$;
ROLLBACK;
