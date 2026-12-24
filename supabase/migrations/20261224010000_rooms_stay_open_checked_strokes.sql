-- Study rooms: three fixes.
--
-- 1. A room no longer ends the moment its last member leaves. "Leave" is also
--    sent when a tab reloads, when the browser discards a background tab and
--    when the app is switched on a tablet, so a host working alone lost the
--    room and everything drawn in it by reloading the page. An empty room now
--    stays open for a grace period and is closed by the existing 10-minute job.
-- 2. The 6-hour limit could be lifted by the host: created_at was an ordinary
--    writable column and the limit was computed from it, and a closed room
--    could be set back to 'active'.
-- 3. room_strokes stored whatever JSON a member posted. Every member's canvas
--    replays every stroke, so one malformed row broke the room for everyone,
--    and a row whose payload named another stroke's id replaced that stroke.

-- ── 1. Empty rooms get a grace period ───────────────────────────────────────
ALTER TABLE public.study_rooms ADD COLUMN IF NOT EXISTS empty_since timestamp with time zone;

COMMENT ON COLUMN public.study_rooms.empty_since IS
  'When the last member left. NULL while somebody is in the room. Maintained by room_members_occupancy.';

CREATE OR REPLACE FUNCTION public.track_room_occupancy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.study_rooms SET empty_since = NULL
     WHERE id = NEW.room_id AND empty_since IS NOT NULL;
    RETURN NULL;
  END IF;
  UPDATE public.study_rooms r SET empty_since = now()
   WHERE r.id = OLD.room_id AND r.status = 'active'
     AND NOT EXISTS (SELECT 1 FROM public.room_members m WHERE m.room_id = OLD.room_id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.track_room_occupancy() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS room_members_occupancy ON public.room_members;
CREATE TRIGGER room_members_occupancy AFTER INSERT OR DELETE ON public.room_members
  FOR EACH ROW EXECUTE FUNCTION public.track_room_occupancy();

-- Leaving removes the membership and nothing else. Both functions still report
-- whether the caller was the last member; neither closes the room any more.
CREATE OR REPLACE FUNCTION public.leave_room_atomic(p_room_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_deleted integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RETURN 'unauthenticated';
  END IF;

  DELETE FROM public.room_members
   WHERE room_id = p_room_id
     AND user_id = v_uid;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF v_deleted = 0 THEN
    RETURN 'not_member';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.room_members WHERE room_id = p_room_id
  ) THEN
    RETURN 'last';
  END IF;

  RETURN 'left';
END;
$function$
;

CREATE OR REPLACE FUNCTION public.leave_room_atomic(p_room_id uuid, p_user_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_removed integer;
BEGIN
  -- Same row lock used by join_room_atomic: a join cannot race the "room is empty" mark.
  PERFORM 1 FROM public.study_rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  DELETE FROM public.room_members WHERE room_id = p_room_id AND user_id = p_user_id;
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  IF v_removed = 0 THEN RETURN false; END IF;
  RETURN NOT EXISTS(SELECT 1 FROM public.room_members WHERE room_id = p_room_id);
END;
$function$
;

-- The 10-minute job: past expiry, or empty for more than 10 minutes. (Before,
-- "empty" was judged by the room's age, so a room older than 10 minutes was
-- closed at the next run even if its last member had left a second earlier.)
CREATE OR REPLACE FUNCTION public.close_expired_rooms()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_closed integer;
BEGIN
  UPDATE public.study_rooms sr
  SET status = 'closed'
  WHERE sr.status = 'active'
    AND (
      sr.expires_at < now()
      OR (
        coalesce(sr.empty_since, sr.created_at) < now() - interval '10 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM public.room_members rm
          WHERE rm.room_id = sr.id
        )
      )
    );
  GET DIAGNOSTICS v_closed = ROW_COUNT;
  RETURN v_closed;
END;
$function$
;

-- ── 2. The 6-hour limit cannot be moved by the host ─────────────────────────
CREATE OR REPLACE FUNCTION public.enforce_room_plan_limits() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  l public.plan_limits;
  v_max_end timestamptz;
BEGIN
  IF NOT public.plan_limits_apply() THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    l := public.effective_plan_limits(NEW.host_user_id);
    IF NOT l.can_create_rooms THEN
      RAISE EXCEPTION 'A Premium or Pro plan is required to create study rooms'
        USING ERRCODE = 'PLM01', HINT = 'plan_limit:rooms';
    END IF;
    NEW.max_members := least(greatest(coalesce(NEW.max_members, l.max_room_members), 2), l.max_room_members);
    -- A room starts now, open and empty, whatever the request says.
    NEW.created_at := now();
    NEW.status := 'active';
    NEW.empty_since := NULL;
    v_max_end := now() + interval '6 hours';
    NEW.expires_at := least(coalesce(NEW.expires_at, v_max_end), v_max_end);
    RETURN NEW;
  END IF;
  -- UPDATE: hosts may close or shrink a room, never grow it past their plan.
  IF NEW.host_user_id IS DISTINCT FROM OLD.host_user_id THEN
    RAISE EXCEPTION 'Room host cannot be changed' USING ERRCODE = '42501';
  END IF;
  -- The start time is fixed; the limit below is measured from it.
  NEW.created_at := OLD.created_at;
  -- Only the membership trigger (one level down) records when a room emptied.
  IF pg_trigger_depth() = 1 THEN NEW.empty_since := OLD.empty_since; END IF;
  IF OLD.status = 'closed' AND NEW.status IS DISTINCT FROM 'closed' THEN
    RAISE EXCEPTION 'A room that has ended cannot be opened again' USING ERRCODE = '42501';
  END IF;
  IF NEW.max_members IS DISTINCT FROM OLD.max_members THEN
    l := public.effective_plan_limits(OLD.host_user_id);
    NEW.max_members := least(greatest(coalesce(NEW.max_members, 2), 2), l.max_room_members);
  END IF;
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    v_max_end := coalesce(OLD.created_at, now()) + interval '6 hours';
    NEW.expires_at := least(coalesce(NEW.expires_at, v_max_end), v_max_end);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.enforce_room_plan_limits() FROM PUBLIC, anon, authenticated;

-- Rooms that can only exist through the gap above (a start time in the future,
-- or an end more than 6 hours away) are ended.
UPDATE public.study_rooms
   SET status = 'closed'
 WHERE status = 'active'
   AND (created_at > now() + interval '5 minutes' OR expires_at > now() + interval '6 hours');

-- ── 3. Strokes are checked before they are stored ───────────────────────────
-- The limits are far above anything the drawing tools produce; the client
-- applies the same ones (src/lib/roomStrokes.ts).
CREATE OR REPLACE FUNCTION public.check_room_stroke() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  s jsonb := NEW.stroke;
  v_size numeric;
  v_w numeric;
  v_h numeric;
  v_points integer;
BEGIN
  -- The same stroke sent again (its first answer was lost): let the primary key answer.
  IF EXISTS (SELECT 1 FROM public.room_strokes WHERE id = NEW.id) THEN RETURN NEW; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.study_rooms r
     WHERE r.id = NEW.room_id AND r.status = 'active' AND (r.expires_at IS NULL OR r.expires_at > now())
  ) THEN
    RAISE EXCEPTION 'This room has ended' USING ERRCODE = 'RMS01';
  END IF;

  IF jsonb_typeof(s) IS DISTINCT FROM 'object' OR octet_length(s::text) > 1048576
     OR char_length(NEW.page_key) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Not a valid stroke' USING ERRCODE = 'RMS02';
  END IF;
  v_size := CASE WHEN jsonb_typeof(s->'size') = 'number' THEN (s->>'size')::numeric END;
  v_w := CASE WHEN jsonb_typeof(s->'canvasW') = 'number' THEN (s->>'canvasW')::numeric END;
  v_h := CASE WHEN jsonb_typeof(s->'canvasH') = 'number' THEN (s->>'canvasH')::numeric END;
  v_points := CASE WHEN jsonb_typeof(s->'points') = 'array' THEN jsonb_array_length(s->'points') END;
  IF coalesce(s->>'tool', '') NOT IN ('pen', 'eraser', 'line')
     OR coalesce(s->>'penType', 'normal') NOT IN ('normal', 'marker', 'highlighter')
     OR coalesce(s->>'compositeMode', 'source-over') NOT IN ('source-over', 'destination-out')
     OR jsonb_typeof(s->'color') IS DISTINCT FROM 'string' OR char_length(s->>'color') > 64
     OR v_size IS NULL OR v_size <= 0 OR v_size > 1000
     OR v_w IS NULL OR v_w < 1 OR v_w > 100000
     OR v_h IS NULL OR v_h < 1 OR v_h > 100000
     OR v_points IS NULL OR v_points < 1 OR v_points > 20000 THEN
    RAISE EXCEPTION 'Not a valid stroke' USING ERRCODE = 'RMS02';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(s->'points') AS e(p)
     WHERE CASE
       WHEN jsonb_typeof(e.p) = 'object' AND jsonb_typeof(e.p->'x') = 'number' AND jsonb_typeof(e.p->'y') = 'number'
       THEN abs((e.p->>'x')::numeric) > 1000000 OR abs((e.p->>'y')::numeric) > 1000000
       ELSE true END
  ) THEN
    RAISE EXCEPTION 'Not a valid stroke' USING ERRCODE = 'RMS02';
  END IF;

  -- Order and time are the server's, and the row is the stroke: a payload
  -- cannot carry another stroke's id (clients merge strokes by id).
  NEW.seq := nextval('public.room_strokes_seq_seq');
  NEW.created_at := now();
  NEW.stroke := jsonb_set(s - 'seq', '{id}', to_jsonb(NEW.id::text));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.check_room_stroke() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS room_strokes_check ON public.room_strokes;
CREATE TRIGGER room_strokes_check BEFORE INSERT ON public.room_strokes
  FOR EACH ROW EXECUTE FUNCTION public.check_room_stroke();
