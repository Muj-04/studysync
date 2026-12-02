-- DASH-01: count dashboard totals in the database.
--
-- The dashboard used to fetch every note, bookmark and drawing row and count
-- them in the browser. PostgREST caps a select at 1000 rows, so totals were
-- wrong for larger accounts. dashboard_summary() returns the totals, the most
-- recently touched documents with their per-document counts, and the latest
-- bookmarks, in one jsonb value (a single row, so no row cap applies).
--
-- A row counts when its document still exists and the row belongs to the
-- document's current generation (rows from an older copy of a re-added file
-- don't count). A missing generation on either side counts, as the client did.
-- SECURITY INVOKER: row-level security limits every table to the caller's rows,
-- and the user_id filters keep the plans on the per-user indexes.

CREATE FUNCTION public.dashboard_summary(p_doc_limit integer DEFAULT 10, p_bookmark_limit integer DEFAULT 6)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  WITH me AS (SELECT auth.uid() AS uid),
  docs AS (
    SELECT d.id, d.name, d.generation, d.updated_at
    FROM public.documents d, me WHERE d.user_id = me.uid
  ),
  rows AS (
    SELECT 'voice' AS kind, r.document_id, r.document_generation, NULL::text AS id, NULL::integer AS virtual_index, NULL::text AS label, NULL::timestamptz AS created_at
      FROM public.voice_notes r, me WHERE r.user_id = me.uid
    UNION ALL
    SELECT 'text', r.document_id, r.document_generation, NULL, NULL, NULL, NULL
      FROM public.text_notes r, me WHERE r.user_id = me.uid
    UNION ALL
    SELECT 'bookmark', r.document_id, r.document_generation, r.id, r.virtual_index, r.label, r.created_at
      FROM public.bookmarks r, me WHERE r.user_id = me.uid
    UNION ALL
    SELECT 'drawing', r.document_id, r.document_generation, NULL, NULL, NULL, NULL
      FROM public.drawings r, me WHERE r.user_id = me.uid
  ),
  current_rows AS (
    SELECT rows.*, docs.name AS doc_name
    FROM rows JOIN docs ON docs.id = rows.document_id
    WHERE docs.generation IS NULL OR rows.document_generation IS NULL
       OR rows.document_generation = docs.generation
  ),
  per_doc AS (
    SELECT document_id,
      count(*) FILTER (WHERE kind = 'voice')    AS voice,
      count(*) FILTER (WHERE kind = 'text')     AS text,
      count(*) FILTER (WHERE kind = 'bookmark') AS bookmark,
      count(*) FILTER (WHERE kind = 'drawing')  AS drawing
    FROM current_rows GROUP BY document_id
  ),
  recent_docs AS (
    SELECT docs.*, coalesce(p.voice, 0) AS voice, coalesce(p.text, 0) AS text,
           coalesce(p.bookmark, 0) AS bookmark, coalesce(p.drawing, 0) AS drawing
    FROM docs LEFT JOIN per_doc p ON p.document_id = docs.id
    ORDER BY docs.updated_at DESC NULLS LAST, docs.id
    LIMIT greatest(0, least(coalesce(p_doc_limit, 10), 100))
  ),
  recent_bookmarks AS (
    SELECT id, document_id, virtual_index, label, doc_name, created_at
    FROM current_rows WHERE kind = 'bookmark'
    ORDER BY created_at DESC NULLS LAST, id
    LIMIT greatest(0, least(coalesce(p_bookmark_limit, 6), 50))
  )
  SELECT jsonb_build_object(
    'total_documents', (SELECT count(*) FROM docs),
    'total_voice',     (SELECT count(*) FROM current_rows WHERE kind = 'voice'),
    'total_text',      (SELECT count(*) FROM current_rows WHERE kind = 'text'),
    'total_bookmarks', (SELECT count(*) FROM current_rows WHERE kind = 'bookmark'),
    'total_drawings',  (SELECT count(*) FROM current_rows WHERE kind = 'drawing'),
    'docs', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'name', name, 'voice', voice, 'text', text, 'bookmark', bookmark, 'drawing', drawing)
        ORDER BY updated_at DESC NULLS LAST, id) FROM recent_docs), '[]'::jsonb),
    'recent_bookmarks', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'document_id', document_id, 'virtual_index', virtual_index, 'label', label, 'doc_name', doc_name)
        ORDER BY created_at DESC NULLS LAST, id) FROM recent_bookmarks), '[]'::jsonb)
  )
$$;
REVOKE ALL ON FUNCTION public.dashboard_summary(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dashboard_summary(integer, integer) TO authenticated;
