BEGIN;

INSERT INTO public.users(id, username) VALUES
  ('00000000-0000-4000-8000-000000000001', 'sender'),
  ('00000000-0000-4000-8000-000000000002', 'receiver'),
  ('00000000-0000-4000-8000-000000000003', 'viewer');
INSERT INTO public.live_sessions(id, host_id) VALUES
  ('00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000001');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', true);
SET LOCAL ROLE authenticated;

SELECT set_config('request.realtime.topic', 'live:00000000-0000-4000-8000-000000000010', true);
DO $$
BEGIN
  BEGIN
    INSERT INTO realtime.messages(topic, payload) VALUES (realtime.topic(), 'old client');
    RAISE EXCEPTION 'Old live protocol was allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;
SELECT set_config('request.realtime.topic', 'live-v2:00000000-0000-4000-8000-000000000010', true);
INSERT INTO realtime.messages(topic, payload) VALUES (realtime.topic(), 'updated client');

DO $$
DECLARE wallet jsonb;
BEGIN
  BEGIN
    PERFORM balance FROM public.live_gift_wallets;
    RAISE EXCEPTION 'Direct wallet access was allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  wallet := public.live_gift_wallet(jsonb_build_object('balance', 1000, 'spent', 10,
    'received', 5, 'lastDailyCreditDate', (now() AT TIME ZONE 'UTC')::date));
  IF (wallet->>'balance')::bigint <> 1000 THEN RAISE EXCEPTION 'Legacy import failed'; END IF;
  wallet := public.live_gift_wallet('{"balance":999999}'::jsonb);
  IF (wallet->>'balance')::bigint <> 1000 THEN RAISE EXCEPTION 'Legacy imported more than once'; END IF;
  wallet := public.send_live_gift('00000000-0000-4000-8000-000000000020',
    '00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000002', 'sports-car');
  IF (wallet->>'balance')::bigint <> 800 THEN RAISE EXCEPTION 'Gift debit failed'; END IF;
  wallet := public.send_live_gift('00000000-0000-4000-8000-000000000020',
    '00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000002', 'sports-car');
  IF (wallet->>'balance')::bigint <> 800 THEN RAISE EXCEPTION 'Retry debited twice'; END IF;
  BEGIN
    PERFORM public.send_live_gift('00000000-0000-4000-8000-000000000020',
      '00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000002', 'rose');
    RAISE EXCEPTION 'Changed retry was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Gift request does not match' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.send_live_gift('00000000-0000-4000-8000-000000000021',
      '00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000002', 'dragon');
    RAISE EXCEPTION 'Overspending was allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Not enough points' THEN RAISE; END IF;
  END;
END;
$$;

RESET ROLE;
UPDATE public.live_sessions SET visibility = 'selected' WHERE id = '00000000-0000-4000-8000-000000000010';
SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000003', true);
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM public.send_live_gift('00000000-0000-4000-8000-000000000020',
      '00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000002', 'sports-car');
    RAISE EXCEPTION 'Another sender reused the gift request';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Gift request does not match' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.live_gift_totals('00000000-0000-4000-8000-000000000010');
    RAISE EXCEPTION 'Uninvited viewer accessed gift totals';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'Livestream unavailable' THEN RAISE; END IF;
  END;
END;
$$;
RESET ROLE;
INSERT INTO public.live_session_invites VALUES ('00000000-0000-4000-8000-000000000010', '00000000-0000-4000-8000-000000000003');
INSERT INTO public.follows VALUES
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003', 'accepted'),
  ('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001', 'accepted');
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  IF jsonb_array_length(public.live_gift_totals('00000000-0000-4000-8000-000000000010')) <> 1 THEN
    RAISE EXCEPTION 'Invited viewer could not read gift totals';
  END IF;
END;
$$;
RESET ROLE;
DELETE FROM public.users WHERE id = '00000000-0000-4000-8000-000000000001';
DELETE FROM public.live_sessions WHERE id = '00000000-0000-4000-8000-000000000010';
SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000002', true);
SET LOCAL ROLE authenticated;
DO $$
DECLARE wallet jsonb;
BEGIN
  wallet := public.live_gift_wallet(jsonb_build_object('balance', 50, 'lastDailyCreditDate',
    (now() AT TIME ZONE 'UTC')::date));
  IF (wallet->>'balance')::bigint <> 250 OR (wallet->>'received')::bigint <> 200 THEN
    RAISE EXCEPTION 'Payout or later legacy import failed';
  END IF;
END;
$$;
RESET ROLE;
UPDATE public.live_gift_wallets SET daily_credit_date = (now() AT TIME ZONE 'UTC')::date - 1
  WHERE user_id = '00000000-0000-4000-8000-000000000002';
SET LOCAL ROLE authenticated;
DO $$
DECLARE wallet jsonb;
BEGIN
  wallet := public.live_gift_wallet(NULL);
  IF (wallet->>'balance')::bigint <> 450 THEN RAISE EXCEPTION 'Daily credit missing'; END IF;
  wallet := public.live_gift_wallet(NULL);
  IF (wallet->>'balance')::bigint <> 450 THEN RAISE EXCEPTION 'Daily credit applied twice'; END IF;
END;
$$;
RESET ROLE;
INSERT INTO public.users(id, username) VALUES ('00000000-0000-4000-8000-000000000004', 'retry_sender');
INSERT INTO public.live_sessions(id, host_id) VALUES
  ('00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000004');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000004', true);
SET LOCAL ROLE authenticated;
SELECT public.live_gift_wallet(jsonb_build_object('balance', 1000, 'lastDailyCreditDate', (now() AT TIME ZONE 'UTC')::date));
SELECT public.send_live_gift('00000000-0000-4000-8000-000000000022',
  '00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000002', 'sports-car');
RESET ROLE;
DELETE FROM public.live_sessions WHERE id = '00000000-0000-4000-8000-000000000011';
SET LOCAL ROLE authenticated;
DO $$
DECLARE wallet jsonb;
BEGIN
  wallet := public.send_live_gift('00000000-0000-4000-8000-000000000022',
    '00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000002', 'sports-car');
  IF (wallet->>'balance')::bigint <> 800 THEN RAISE EXCEPTION 'Retry after stream close failed'; END IF;
END;
$$;
ROLLBACK;
