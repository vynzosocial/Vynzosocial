DO $$
BEGIN
  LOCK TABLE public.live_sessions IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.live_sessions WHERE is_active IS TRUE) THEN
    RAISE EXCEPTION 'End all active livestreams before enabling the shared gift wallet';
  END IF;
END;
$$;

CREATE FUNCTION private.can_access_live_session(p_session_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT (SELECT auth.uid()) IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.account_lifecycle WHERE user_id = (SELECT auth.uid()))
    AND NOT private.is_deleted_account((SELECT auth.uid()))
    AND EXISTS (
      SELECT 1 FROM public.live_sessions AS session
      WHERE session.id = p_session_id AND session.is_active IS TRUE
        AND NOT EXISTS (SELECT 1 FROM public.account_lifecycle WHERE user_id = session.host_id)
        AND NOT private.is_deleted_account(session.host_id)
        AND NOT EXISTS (
          SELECT 1 FROM public.blocks AS block
          WHERE (block.blocker_id = (SELECT auth.uid()) AND block.blocked_id = session.host_id)
            OR (block.blocker_id = session.host_id AND block.blocked_id = (SELECT auth.uid()))
        )
        AND (
          session.visibility = 'public'
          OR session.host_id = (SELECT auth.uid())
          OR (
            session.visibility = 'friends'
            AND EXISTS (
              SELECT 1 FROM public.follows AS follow
              WHERE follow.status = 'accepted'
                AND ((follow.follower_id = (SELECT auth.uid()) AND follow.following_id = session.host_id)
                  OR (follow.follower_id = session.host_id AND follow.following_id = (SELECT auth.uid())))
            )
          )
          OR (
            session.visibility = 'selected'
            AND EXISTS (
              SELECT 1 FROM public.live_session_invites AS invite
              WHERE invite.live_session_id = session.id AND invite.user_id = (SELECT auth.uid())
            )
            AND EXISTS (
              SELECT 1 FROM public.follows
              WHERE follower_id = (SELECT auth.uid()) AND following_id = session.host_id AND status = 'accepted'
            )
            AND EXISTS (
              SELECT 1 FROM public.follows
              WHERE follower_id = session.host_id AND following_id = (SELECT auth.uid()) AND status = 'accepted'
            )
          )
        )
    );
$$;
REVOKE ALL ON FUNCTION private.can_access_live_session(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.can_access_live_topic(p_topic text)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF p_topic IS DISTINCT FROM (SELECT realtime.topic())
    OR p_topic IS NULL
    OR p_topic !~* '^live-v2:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  RETURN private.can_access_live_session(substring(p_topic FROM 9)::uuid);
END;
$$;
REVOKE ALL ON FUNCTION private.can_access_live_topic(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.can_access_live_topic(text) TO authenticated;

CREATE TABLE public.live_gift_wallets (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  balance bigint NOT NULL DEFAULT 0 CHECK (balance BETWEEN 0 AND 9007199254740991),
  spent bigint NOT NULL DEFAULT 0 CHECK (spent BETWEEN 0 AND 9007199254740991),
  received bigint NOT NULL DEFAULT 0 CHECK (received BETWEEN 0 AND 9007199254740991),
  daily_credit_date date,
  legacy_migrated boolean NOT NULL DEFAULT false
);

CREATE TABLE public.live_gift_transactions (
  id uuid PRIMARY KEY,
  session_id uuid REFERENCES public.live_sessions(id) ON DELETE SET NULL,
  original_session_id uuid NOT NULL,
  sender_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  receiver_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  gift_id text NOT NULL,
  points integer NOT NULL CHECK (points > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (sender_id <> receiver_id),
  CHECK (session_id IS NULL OR session_id = original_session_id)
);

CREATE INDEX live_gift_transactions_session_receiver_idx
  ON public.live_gift_transactions(session_id, receiver_id);

ALTER TABLE public.live_gift_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.live_gift_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_gift_wallets, public.live_gift_transactions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.live_gift_wallets, public.live_gift_transactions TO service_role;

CREATE FUNCTION public.live_gift_wallet(p_legacy jsonb DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_wallet public.live_gift_wallets%ROWTYPE;
  v_balance bigint := 0;
  v_spent bigint := 0;
  v_received bigint := 0;
  v_date date;
  v_today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  IF p_legacy IS NOT NULL THEN
    IF jsonb_typeof(p_legacy) <> 'object'
      OR COALESCE(p_legacy->>'balance', '0') !~ '^[0-9]{1,15}$'
      OR COALESCE(p_legacy->>'spent', '0') !~ '^[0-9]{1,15}$'
      OR COALESCE(p_legacy->>'received', '0') !~ '^[0-9]{1,15}$' THEN
      RAISE EXCEPTION 'Invalid legacy wallet';
    END IF;
    v_balance := COALESCE((p_legacy->>'balance')::bigint, 0);
    v_spent := COALESCE((p_legacy->>'spent')::bigint, 0);
    v_received := COALESCE((p_legacy->>'received')::bigint, 0);
    IF p_legacy->>'lastDailyCreditDate' = v_today::text THEN v_date := v_today; END IF;
  END IF;
  INSERT INTO public.live_gift_wallets(user_id) VALUES (v_user)
    ON CONFLICT (user_id) DO NOTHING;
  UPDATE public.live_gift_wallets
    SET balance = balance + v_balance, spent = spent + v_spent,
        received = received + v_received, daily_credit_date = v_date,
        legacy_migrated = true
    WHERE user_id = v_user AND NOT legacy_migrated;
  UPDATE public.live_gift_wallets
    SET balance = balance + 200, daily_credit_date = v_today
    WHERE user_id = v_user AND daily_credit_date IS DISTINCT FROM v_today;
  SELECT * INTO STRICT v_wallet FROM public.live_gift_wallets WHERE user_id = v_user;
  RETURN jsonb_build_object('balance', v_wallet.balance, 'spent', v_wallet.spent,
    'received', v_wallet.received, 'dailyCreditDate', v_wallet.daily_credit_date);
END;
$$;

CREATE FUNCTION public.send_live_gift(p_id uuid, p_session_id uuid, p_receiver_id uuid, p_gift_id text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_sender uuid := auth.uid();
  v_points integer;
  v_existing public.live_gift_transactions%ROWTYPE;
  v_wallet public.live_gift_wallets%ROWTYPE;
BEGIN
  IF v_sender IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  IF p_id IS NULL OR p_session_id IS NULL OR p_receiver_id IS NULL OR p_receiver_id = v_sender THEN
    RAISE EXCEPTION 'Invalid gift recipient';
  END IF;
  v_points := CASE
    WHEN p_gift_id IN ('like','rose','heart','star','clap') THEN 1
    WHEN p_gift_id IN ('fire','coffee','cake') THEN 5
    WHEN p_gift_id IN ('balloon','diamond') THEN 10
    WHEN p_gift_id IN ('crown','microphone') THEN 20
    WHEN p_gift_id IN ('headphones','gamepad') THEN 30
    WHEN p_gift_id IN ('camera','sunglasses','rocket','super-chat') THEN 100
    WHEN p_gift_id IN ('treasure-box','sports-car') THEN 200
    WHEN p_gift_id IN ('motorbike','golden-ring') THEN 500
    WHEN p_gift_id = 'vip-badge' THEN 750
    WHEN p_gift_id = 'magic-wand' THEN 1000
    WHEN p_gift_id = 'helicopter' THEN 1250
    WHEN p_gift_id = 'lion' THEN 1500
    WHEN p_gift_id = 'dragon' THEN 2000
    WHEN p_gift_id = 'yacht' THEN 2500
    WHEN p_gift_id = 'castle' THEN 3000
    WHEN p_gift_id = 'galaxy' THEN 4000
    WHEN p_gift_id = 'meteor' THEN 5000
    WHEN p_gift_id = 'phoenix' THEN 6500
    WHEN p_gift_id = 'king-throne' THEN 8000
    WHEN p_gift_id = 'universe' THEN 10000
    WHEN p_gift_id = 'legend-drop' THEN 15000
    ELSE NULL END;
  IF v_points IS NULL THEN RAISE EXCEPTION 'Invalid gift'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_id::text, 0));
  SELECT * INTO v_existing FROM public.live_gift_transactions WHERE id = p_id;
  IF FOUND THEN
    IF v_existing.sender_id IS DISTINCT FROM v_sender OR v_existing.original_session_id <> p_session_id
      OR v_existing.receiver_id <> p_receiver_id OR v_existing.gift_id <> p_gift_id THEN
      RAISE EXCEPTION 'Gift request does not match';
    END IF;
    SELECT * INTO STRICT v_wallet FROM public.live_gift_wallets WHERE user_id = v_sender;
    RETURN jsonb_build_object('id', p_id, 'balance', v_wallet.balance, 'spent', v_wallet.spent,
      'received', v_wallet.received, 'dailyCreditDate', v_wallet.daily_credit_date);
  END IF;
  IF NOT private.can_access_live_session(p_session_id) THEN
    RAISE EXCEPTION 'Livestream unavailable';
  END IF;
  PERFORM 1 FROM public.live_sessions WHERE id = p_session_id AND is_active IS TRUE FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Livestream unavailable'; END IF;
  SELECT * INTO v_wallet FROM public.live_gift_wallets WHERE user_id = v_sender FOR UPDATE;
  IF NOT FOUND OR NOT v_wallet.legacy_migrated THEN RAISE EXCEPTION 'Wallet not initialized'; END IF;
  IF v_wallet.balance < v_points THEN RAISE EXCEPTION 'Not enough points'; END IF;
  INSERT INTO public.live_gift_transactions(id, session_id, original_session_id, sender_id, receiver_id, gift_id, points)
    VALUES (p_id, p_session_id, p_session_id, v_sender, p_receiver_id, p_gift_id, v_points);
  UPDATE public.live_gift_wallets SET balance = balance - v_points, spent = spent + v_points
    WHERE user_id = v_sender RETURNING * INTO v_wallet;
  RETURN jsonb_build_object('id', p_id, 'balance', v_wallet.balance, 'spent', v_wallet.spent,
    'received', v_wallet.received, 'dailyCreditDate', v_wallet.daily_credit_date);
END;
$$;

CREATE FUNCTION public.live_gift_event(p_session_id uuid, p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_event public.live_gift_transactions%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT private.can_access_live_session(p_session_id) THEN
    RAISE EXCEPTION 'Livestream unavailable';
  END IF;
  SELECT * INTO v_event FROM public.live_gift_transactions
    WHERE session_id = p_session_id AND id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Gift not found'; END IF;
  RETURN jsonb_build_object('id', v_event.id, 'senderUserId', v_event.sender_id,
    'receiverUserId', v_event.receiver_id, 'giftId', v_event.gift_id,
    'points', v_event.points, 'created_at', v_event.created_at);
END;
$$;

CREATE FUNCTION public.live_gift_totals(p_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_totals jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT private.can_access_live_session(p_session_id) THEN
    RAISE EXCEPTION 'Livestream unavailable';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('userId', receiver_id, 'points', points)), '[]'::jsonb)
    INTO v_totals
    FROM (SELECT receiver_id, sum(points) AS points FROM public.live_gift_transactions
      WHERE session_id = p_session_id GROUP BY receiver_id) AS totals;
  RETURN v_totals;
END;
$$;

CREATE FUNCTION private.pay_live_gifts_on_end()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.live_gift_wallets(user_id, balance, received)
    SELECT receiver_id, sum(points), sum(points)
    FROM public.live_gift_transactions WHERE session_id = OLD.id
    GROUP BY receiver_id ORDER BY receiver_id
  ON CONFLICT (user_id) DO UPDATE
    SET balance = public.live_gift_wallets.balance + EXCLUDED.balance,
        received = public.live_gift_wallets.received + EXCLUDED.received;
  RETURN OLD;
END;
$$;

CREATE TRIGGER pay_live_gifts_before_delete
BEFORE DELETE ON public.live_sessions FOR EACH ROW
EXECUTE FUNCTION private.pay_live_gifts_on_end();

REVOKE ALL ON FUNCTION private.pay_live_gifts_on_end() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.live_gift_wallet(jsonb), public.send_live_gift(uuid, uuid, uuid, text),
  public.live_gift_event(uuid, uuid), public.live_gift_totals(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.live_gift_wallet(jsonb), public.send_live_gift(uuid, uuid, uuid, text),
  public.live_gift_event(uuid, uuid), public.live_gift_totals(uuid) TO authenticated;
