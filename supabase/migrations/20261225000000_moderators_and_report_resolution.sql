-- Moderators and the outcome of a report.
--
-- Reports (20261224020000) could be written by users but read by nobody except
-- through the database. This adds:
--   - public.moderators: who may read and close reports. Rows are added by the
--     owner in the database (README, "Reports and moderators"); there is no
--     way to become a moderator from the app.
--   - who closed a report and an optional note.
-- Reports are read and closed through /api/moderation/reports, which checks
-- this table and then works with the service role. Nothing here widens what an
-- ordinary user can read: a user sees only their own moderators row (so the
-- app can show them the Reports link) and none of the new report columns.

CREATE TABLE public.moderators (
  user_id uuid NOT NULL PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  added_at timestamp with time zone NOT NULL DEFAULT now()
);
ALTER TABLE public.moderators ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.moderators FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.moderators TO authenticated;
GRANT ALL ON TABLE public.moderators TO service_role;
CREATE POLICY moderators_select_own ON public.moderators FOR SELECT TO authenticated USING (user_id = auth.uid());

ALTER TABLE public.content_reports
  ADD COLUMN resolved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN resolution_note text NOT NULL DEFAULT '',
  ADD CONSTRAINT content_reports_resolution_note_length CHECK (char_length(resolution_note) <= 1000);
CREATE INDEX content_reports_target_idx ON public.content_reports USING btree (target_type, target_id);
