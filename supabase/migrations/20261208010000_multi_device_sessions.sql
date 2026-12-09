-- Paid plans: allow up to 3 signed-in devices at once (#85). One row per
-- (user, device) instead of one row per user. A device signed out to make room
-- is marked revoked (an UPDATE, which realtime can deliver to that device),
-- not deleted.

ALTER TABLE public.active_sessions ADD COLUMN IF NOT EXISTS revoked boolean NOT NULL DEFAULT false;

-- Keep the newest row per (user, session) before adding the new unique key.
DELETE FROM public.active_sessions a
 USING public.active_sessions b
 WHERE a.user_id = b.user_id AND a.session_id = b.session_id AND a.ctid < b.ctid;

ALTER TABLE public.active_sessions DROP CONSTRAINT IF EXISTS active_sessions_user_id_key;
ALTER TABLE public.active_sessions DROP CONSTRAINT IF EXISTS active_sessions_user_session_key;
ALTER TABLE public.active_sessions ADD CONSTRAINT active_sessions_user_session_key UNIQUE (user_id, session_id);
