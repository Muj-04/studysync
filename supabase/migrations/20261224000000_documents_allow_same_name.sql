-- Two different files may have the same name ("lecture.pdf", "notes.pdf").
-- A document is identified by its id (derived from the file's bytes and the
-- account), never by its name. The unique rule on (user_id, name) rejected the
-- second file: it never registered, and none of its notes synced.
--
-- documents_owner_quota_idx stays as the index on user_id.
ALTER TABLE public.documents DROP CONSTRAINT IF EXISTS documents_user_id_name_key;
