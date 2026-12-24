-- Community safety: server-side limits, blocking, reporting.
--
-- Before this migration:
-- - post and comment length limits existed only in the browser, so any signed-in
--   account could store megabyte comments through the REST API, and the feed
--   then downloaded them for every viewer;
-- - nothing let a user block another user or report a post, comment or message;
-- - a friend request could be sent, withdrawn and sent again without limit, and
--   each one notified the other person.

-- ── 1. Length limits ────────────────────────────────────────────────────────
-- The same limits the app applies (src/lib/supabase/community.ts). NOT VALID:
-- they bind every new and changed row; rows that already exist are not judged,
-- so this cannot fail on old data.
ALTER TABLE public.community_posts
  ADD CONSTRAINT community_posts_title_length CHECK (char_length(title) BETWEEN 1 AND 200) NOT VALID,
  ADD CONSTRAINT community_posts_description_length CHECK (char_length(description) <= 2000) NOT VALID,
  ADD CONSTRAINT community_posts_tags_limit CHECK (coalesce(array_length(tags, 1), 0) <= 5 AND char_length(array_to_string(tags, '')) <= 250) NOT VALID,
  ADD CONSTRAINT community_posts_pages_size CHECK (pg_column_size(pages) <= 20971520) NOT VALID;
ALTER TABLE public.post_comments
  ADD CONSTRAINT post_comments_content_length CHECK (char_length(content) BETWEEN 1 AND 1000) NOT VALID;

-- ── 2. Blocking ─────────────────────────────────────────────────────────────
CREATE TABLE public.user_blocks (
  blocker_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  blocked_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CONSTRAINT user_blocks_not_self CHECK (blocker_id <> blocked_id)
);
CREATE INDEX user_blocks_blocked_idx ON public.user_blocks USING btree (blocked_id);
ALTER TABLE public.user_blocks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_blocks FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.user_blocks TO authenticated;
GRANT ALL ON TABLE public.user_blocks TO service_role;
-- A user sees and manages only the blocks they made. Nobody can list who blocked them.
CREATE POLICY user_blocks_select_own ON public.user_blocks FOR SELECT TO authenticated USING (blocker_id = auth.uid());
CREATE POLICY user_blocks_insert_own ON public.user_blocks FOR INSERT TO authenticated WITH CHECK (blocker_id = auth.uid());
CREATE POLICY user_blocks_delete_own ON public.user_blocks FOR DELETE TO authenticated USING (blocker_id = auth.uid());

/** True when the signed-in user and p_other have a block between them, in either direction. */
CREATE FUNCTION public.is_blocked_with(p_other uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_blocks b
     WHERE (b.blocker_id = auth.uid() AND b.blocked_id = p_other)
        OR (b.blocker_id = p_other AND b.blocked_id = auth.uid()))
$$;
REVOKE ALL ON FUNCTION public.is_blocked_with(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_blocked_with(uuid) TO authenticated, service_role;

-- Blocking ends the friendship, the follows and any pending request or room invitation between the two.
CREATE FUNCTION public.apply_user_block() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  DELETE FROM public.friendships f
   WHERE (f.requester_id = NEW.blocker_id AND f.receiver_id = NEW.blocked_id)
      OR (f.requester_id = NEW.blocked_id AND f.receiver_id = NEW.blocker_id);
  DELETE FROM public.follows w
   WHERE (w.follower_id = NEW.blocker_id AND w.following_id = NEW.blocked_id)
      OR (w.follower_id = NEW.blocked_id AND w.following_id = NEW.blocker_id);
  DELETE FROM public.room_invitations i
   WHERE i.status = 'pending'
     AND ((i.inviter_id = NEW.blocker_id AND i.invitee_id = NEW.blocked_id)
       OR (i.inviter_id = NEW.blocked_id AND i.invitee_id = NEW.blocker_id));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.apply_user_block() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER user_blocks_apply AFTER INSERT ON public.user_blocks
  FOR EACH ROW EXECUTE FUNCTION public.apply_user_block();

-- No friend request, follow, direct message or room invitation between two users with
-- a block between them. One message for both directions: it does not say who
-- blocked whom.
CREATE FUNCTION public.refuse_blocked_pair() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  b uuid := (to_jsonb(NEW) ->> TG_ARGV[1])::uuid;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.user_blocks k
     WHERE (k.blocker_id = a AND k.blocked_id = b) OR (k.blocker_id = b AND k.blocked_id = a)
  ) THEN
    RAISE EXCEPTION 'You cannot contact this user' USING ERRCODE = 'UBL01';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.refuse_blocked_pair() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER friendships_refuse_blocked BEFORE INSERT ON public.friendships
  FOR EACH ROW EXECUTE FUNCTION public.refuse_blocked_pair('requester_id', 'receiver_id');
CREATE TRIGGER follows_refuse_blocked BEFORE INSERT ON public.follows
  FOR EACH ROW EXECUTE FUNCTION public.refuse_blocked_pair('follower_id', 'following_id');
CREATE TRIGGER direct_messages_refuse_blocked BEFORE INSERT ON public.direct_messages
  FOR EACH ROW EXECUTE FUNCTION public.refuse_blocked_pair('sender_id', 'recipient_id');
CREATE TRIGGER room_invitations_refuse_blocked BEFORE INSERT ON public.room_invitations
  FOR EACH ROW EXECUTE FUNCTION public.refuse_blocked_pair('inviter_id', 'invitee_id');

-- Posts: neither side of a block sees the other's posts (the feed, likes and
-- comments all go through this function). Unchanged apart from the last line.
CREATE OR REPLACE FUNCTION public.can_view_community_author(p_author uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT auth.uid() IS NOT NULL AND (
    p_author = auth.uid()
    OR CASE coalesce((SELECT s.community_visibility FROM public.user_settings s WHERE s.user_id = p_author), 'everyone')
      WHEN 'everyone' THEN true
      WHEN 'friends' THEN EXISTS (
        SELECT 1 FROM public.friendships f
        WHERE f.status = 'accepted'
          AND ((f.requester_id = auth.uid() AND f.receiver_id = p_author)
            OR (f.receiver_id = auth.uid() AND f.requester_id = p_author)))
      ELSE false
    END)
    AND NOT public.is_blocked_with(p_author)
$function$
;

-- Comments by a blocked user under somebody else's post are hidden too.
CREATE POLICY post_comments_hide_blocked ON public.post_comments AS RESTRICTIVE FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR NOT public.is_blocked_with(user_id));

-- Search does not offer users on either side of a block. Unchanged apart from that line.
CREATE OR REPLACE FUNCTION public.search_users(search_query text)
 RETURNS TABLE(id uuid, username text, email text, avatar_url text)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT p.id,coalesce(p.username,p.handle),''::text,p.avatar_url
  FROM public.profiles p
  WHERE auth.uid() IS NOT NULL AND p.id<>auth.uid()
    AND nullif(trim(search_query),'') IS NOT NULL
    AND (p.username ILIKE '%'||trim(search_query)||'%'
      OR p.handle ILIKE '%'||trim(search_query)||'%')
    AND NOT public.is_blocked_with(p.id)
  ORDER BY CASE WHEN p.username ILIKE trim(search_query)||'%' THEN 0 ELSE 1 END,
    coalesce(p.username,p.handle),p.id
  LIMIT 15;
$function$
;

-- ── 3. Friend requests cannot be used to send notifications in a loop ───────
-- At most 3 requests to the same person, and 40 requests in all, per 24 hours.
-- The log survives a withdrawn request, which is the point.
CREATE TABLE public.friend_request_log (
  requester_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  receiver_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  requested_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX friend_request_log_requester_idx ON public.friend_request_log USING btree (requester_id, requested_at);
ALTER TABLE public.friend_request_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.friend_request_log FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.friend_request_log TO service_role;

CREATE FUNCTION public.limit_friend_requests() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_pair integer;
  v_all integer;
BEGIN
  -- Only requests made by a signed-in user are counted (not restores or admin work).
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  DELETE FROM public.friend_request_log WHERE requester_id = NEW.requester_id AND requested_at < now() - interval '24 hours';
  SELECT count(*) FILTER (WHERE receiver_id = NEW.receiver_id), count(*) INTO v_pair, v_all
    FROM public.friend_request_log WHERE requester_id = NEW.requester_id;
  IF v_pair >= 3 OR v_all >= 40 THEN
    RAISE EXCEPTION 'Too many friend requests. Try again tomorrow.' USING ERRCODE = 'FRQ01';
  END IF;
  INSERT INTO public.friend_request_log (requester_id, receiver_id) VALUES (NEW.requester_id, NEW.receiver_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.limit_friend_requests() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER friendships_limit_requests BEFORE INSERT ON public.friendships
  FOR EACH ROW EXECUTE FUNCTION public.limit_friend_requests();

-- ── 4. Reports ──────────────────────────────────────────────────────────────
-- A user reports a post, a comment, a message they received, or a user. The
-- reported account and a copy of the text are filled in here, from the
-- database, so a report cannot be forged and survives the content being
-- deleted. Only content the reporter can see can be reported, and the copy is
-- not readable by the reporter: a report is not a way to read a post.
-- Reports are read and closed by the owner (service role): there is no
-- moderator screen yet (see README, "Reports and blocking").
CREATE TABLE public.content_reports (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  reporter_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  target_type text NOT NULL,
  target_id uuid NOT NULL,
  reported_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reason text NOT NULL,
  details text NOT NULL DEFAULT '',
  snapshot text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open',
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  resolved_at timestamp with time zone,
  CONSTRAINT content_reports_target_type_check CHECK (target_type IN ('post', 'comment', 'message', 'user')),
  CONSTRAINT content_reports_reason_check CHECK (reason IN ('spam', 'harassment', 'hate', 'sexual', 'self_harm', 'illegal', 'other')),
  CONSTRAINT content_reports_details_length CHECK (char_length(details) <= 1000),
  CONSTRAINT content_reports_status_check CHECK (status IN ('open', 'reviewed', 'actioned', 'dismissed')),
  CONSTRAINT content_reports_once UNIQUE (reporter_id, target_type, target_id)
);
CREATE INDEX content_reports_open_idx ON public.content_reports USING btree (created_at) WHERE status = 'open';
CREATE INDEX content_reports_reported_user_idx ON public.content_reports USING btree (reported_user_id);
ALTER TABLE public.content_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.content_reports FROM PUBLIC, anon, authenticated;
GRANT INSERT ON TABLE public.content_reports TO authenticated;
GRANT SELECT (id, reporter_id, target_type, target_id, reason, details, status, created_at) ON TABLE public.content_reports TO authenticated;
GRANT ALL ON TABLE public.content_reports TO service_role;
CREATE POLICY content_reports_insert_own ON public.content_reports FOR INSERT TO authenticated WITH CHECK (reporter_id = auth.uid());
CREATE POLICY content_reports_select_own ON public.content_reports FOR SELECT TO authenticated USING (reporter_id = auth.uid());

CREATE FUNCTION public.prepare_content_report() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_owner uuid;
  v_text text;
BEGIN
  -- Whatever the request says about these, the database decides.
  NEW.status := 'open'; NEW.created_at := now(); NEW.resolved_at := NULL;
  IF (SELECT count(*) FROM public.content_reports r WHERE r.reporter_id = NEW.reporter_id AND r.created_at > now() - interval '24 hours') >= 30 THEN
    RAISE EXCEPTION 'Too many reports today. Try again tomorrow.' USING ERRCODE = 'RPT02';
  END IF;
  IF NEW.target_type = 'post' THEN
    -- Only a post the reporter can see (the same rule as the feed).
    SELECT p.user_id, p.title || E'\n' || p.description INTO v_owner, v_text
      FROM public.community_posts p
     WHERE p.id = NEW.target_id AND public.can_view_community_author(p.user_id);
  ELSIF NEW.target_type = 'comment' THEN
    -- Only a comment under a post the reporter can see.
    SELECT c.user_id, c.content INTO v_owner, v_text
      FROM public.post_comments c
      JOIN public.community_posts p ON p.id = c.post_id
     WHERE c.id = NEW.target_id AND public.can_view_community_author(p.user_id);
  ELSIF NEW.target_type = 'message' THEN
    -- Only a message the reporter received.
    SELECT m.sender_id, m.content INTO v_owner, v_text
      FROM public.direct_messages m WHERE m.id = NEW.target_id AND m.recipient_id = auth.uid();
  ELSE
    SELECT p.id, coalesce(p.username, p.handle) INTO v_owner, v_text
      FROM public.profiles p WHERE p.id = NEW.target_id;
  END IF;
  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'Nothing to report was found' USING ERRCODE = 'RPT01';
  END IF;
  IF v_owner = NEW.reporter_id THEN
    RAISE EXCEPTION 'You cannot report your own content' USING ERRCODE = 'RPT01';
  END IF;
  NEW.reported_user_id := v_owner;
  NEW.snapshot := left(coalesce(v_text, ''), 4000);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.prepare_content_report() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER content_reports_prepare BEFORE INSERT ON public.content_reports
  FOR EACH ROW EXECUTE FUNCTION public.prepare_content_report();
