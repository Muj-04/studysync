-- QA follow-ups (issues #73, #80, #81): plan rules the pricing page promises.
-- 1. Community posting needs Premium, Pro or VIP (Free = view only).
-- 2. Room invitations to Free accounts return 'plan_required' (they can't join).
-- 3. Referral rewards ignore email aliases of the referrer or of an already-referred account.

CREATE OR REPLACE FUNCTION public.normalize_email_for_dedupe(p_email text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  SELECT CASE
    WHEN p_email IS NULL OR position('@' in p_email) = 0 THEN lower(trim(p_email))
    ELSE (
      SELECT CASE
        WHEN d IN ('gmail.com', 'googlemail.com') THEN replace(split_part(l, '+', 1), '.', '') || '@gmail.com'
        ELSE split_part(l, '+', 1) || '@' || d
      END
      FROM (SELECT split_part(lower(trim(p_email)), '@', 1) AS l, split_part(lower(trim(p_email)), '@', 2) AS d) parts
    )
  END
$function$;
REVOKE ALL ON FUNCTION public.normalize_email_for_dedupe(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.enforce_community_post_plan()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF NOT public.plan_limits_apply() THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = NEW.user_id
       AND (COALESCE(p.is_vip, false) OR COALESCE(p.plan, 'free') IN ('premium', 'pro'))
  ) THEN
    RAISE EXCEPTION 'A Premium or Pro plan is required to post to the community'
      USING ERRCODE = 'PLM01', HINT = 'plan_limit:community';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.enforce_community_post_plan() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS community_post_plan ON public.community_posts;
CREATE TRIGGER community_post_plan BEFORE INSERT ON public.community_posts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_community_post_plan();

CREATE OR REPLACE FUNCTION public.invite_to_room(p_room_id uuid, p_invitee_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_room public.study_rooms%ROWTYPE;
  v_profile public.profiles%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RETURN 'unauthenticated'; END IF;
  IF p_invitee_id IS NULL OR p_invitee_id = v_uid THEN RETURN 'invalid_invitee'; END IF;

  SELECT * INTO v_room
    FROM public.study_rooms
   WHERE id = p_room_id
   FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_room.status <> 'active' THEN RETURN 'closed'; END IF;
  IF v_room.expires_at IS NOT NULL AND v_room.expires_at <= now() THEN RETURN 'expired'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.room_members rm
     WHERE rm.room_id = p_room_id AND rm.user_id = v_uid
  ) THEN
    RETURN 'not_member';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.friendships f
     WHERE f.status = 'accepted'
       AND ((f.requester_id = v_uid AND f.receiver_id = p_invitee_id)
         OR (f.receiver_id = v_uid AND f.requester_id = p_invitee_id))
  ) THEN
    RETURN 'not_friend';
  END IF;

  -- Free accounts cannot join rooms (join_room_atomic returns plan_required),
  -- so don't send them an invitation and a notification they can't use.
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
     WHERE p.id = p_invitee_id
       AND (COALESCE(p.is_vip, false) OR COALESCE(p.plan, 'free') <> 'free')
  ) THEN
    RETURN 'plan_required';
  END IF;

  INSERT INTO public.room_invitations (
    room_id, inviter_id, invitee_id, status, expires_at, accepted_at
  ) VALUES (
    p_room_id, v_uid, p_invitee_id, 'pending',
    COALESCE(v_room.expires_at, now() + interval '6 hours'), NULL
  )
  ON CONFLICT (room_id, invitee_id) DO UPDATE SET
    inviter_id = EXCLUDED.inviter_id,
    status = 'pending',
    expires_at = EXCLUDED.expires_at,
    accepted_at = NULL,
    created_at = now();

  SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;
  INSERT INTO public.notifications (user_id, type, data)
  VALUES (
    p_invitee_id,
    'room_invite',
    jsonb_build_object(
      'room_id', p_room_id,
      'room_name', v_room.document_name,
      'inviter_id', v_uid,
      'inviter_name', v_profile.username,
      'inviter_avatar', v_profile.avatar_url
    )
  );

  RETURN 'invited';
END;
$function$
;

CREATE OR REPLACE FUNCTION public.redeem_referral(p_user_id uuid, p_code text, p_ip_address text DEFAULT NULL::text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_referrer uuid; v_created timestamptz; v_count integer; v_email text;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM auth.users WHERE id=p_user_id AND email_confirmed_at IS NOT NULL) THEN RETURN 'email_unverified'; END IF;
  SELECT id,created_at INTO v_referrer,v_created FROM public.profiles WHERE referral_code=upper(trim(p_code));
  IF v_referrer IS NULL OR v_referrer=p_user_id THEN RETURN 'no_referrer_or_self'; END IF;
  -- One inbox = one person: aliases (name+1@, n.ame@gmail.com) of the referrer,
  -- or of an account that was already referred, earn nothing.
  SELECT public.normalize_email_for_dedupe(email) INTO v_email FROM auth.users WHERE id=p_user_id;
  IF v_email IS NOT NULL AND v_email = (SELECT public.normalize_email_for_dedupe(email) FROM auth.users WHERE id=v_referrer) THEN RETURN 'no_referrer_or_self'; END IF;
  IF v_created > now()-interval '24 hours' THEN RETURN 'referrer_too_new'; END IF;
  -- Lock both accounts in deterministic order. This serializes monthly caps,
  -- repeated redemptions, and reward stacking without reciprocal-referral deadlocks.
  PERFORM 1 FROM public.profiles WHERE id IN (v_referrer,p_user_id) ORDER BY id FOR UPDATE;
  IF NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_user_id) THEN RAISE EXCEPTION 'Profile missing'; END IF;
  IF EXISTS(SELECT 1 FROM public.referrals WHERE referred_id=p_user_id) THEN RETURN 'already_referred'; END IF;
  IF v_email IS NOT NULL AND EXISTS(SELECT 1 FROM public.referrals r JOIN auth.users u ON u.id=r.referred_id
    WHERE public.normalize_email_for_dedupe(u.email)=v_email) THEN RETURN 'already_referred'; END IF;
  IF p_ip_address IS NOT NULL AND EXISTS(SELECT 1 FROM public.referrals WHERE referrer_id=v_referrer AND ip_address::text=p_ip_address) THEN RETURN 'ip_conflict'; END IF;
  SELECT count(*) INTO v_count FROM public.referrals WHERE referrer_id=v_referrer AND reward_granted
    AND created_at >= (date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
  IF v_count >= 10 THEN RETURN 'monthly_cap'; END IF;
  INSERT INTO public.referrals(referrer_id,referred_id,reward_granted,ip_address) VALUES(v_referrer,p_user_id,true,p_ip_address);
  UPDATE public.profiles SET
    referral_expires_at=greatest(coalesce(referral_expires_at,now()),now())+interval '7 days',
    plan=CASE WHEN NOT coalesce(is_vip,false) AND coalesce(plan,'free')='free' THEN 'premium' ELSE plan END
    WHERE id IN(v_referrer,p_user_id);
  RETURN 'ok';
END;
$function$
;
