-- AI chat history, kept per document.
--
-- The AI assistant's conversation used to live only on screen and was lost
-- when the page or document changed. It is now saved per document (the same
-- conversation on every page of that document) and only the latest 10
-- messages are kept: adding an 11th removes the oldest.

CREATE TABLE IF NOT EXISTS public.ai_chat_messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq         bigint GENERATED ALWAYS AS IDENTITY,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('user', 'ai')),
  content     text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 20000),
  cards       jsonb CHECK (cards IS NULL OR (jsonb_typeof(cards) = 'array' AND octet_length(cards::text) <= 50000)),
  page_number integer CHECK (page_number IS NULL OR page_number > 0),
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS ai_chat_messages_owner_doc_idx
  ON public.ai_chat_messages (user_id, document_id, seq DESC);

ALTER TABLE public.ai_chat_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users read own AI chat" ON public.ai_chat_messages;
CREATE POLICY "Users read own AI chat" ON public.ai_chat_messages
  FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));

-- Only into a document the user owns.
DROP POLICY IF EXISTS "Users add own AI chat" ON public.ai_chat_messages;
CREATE POLICY "Users add own AI chat" ON public.ai_chat_messages
  FOR INSERT TO authenticated WITH CHECK (
    user_id = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.documents d WHERE d.id = document_id AND d.user_id = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "Users delete own AI chat" ON public.ai_chat_messages;
CREATE POLICY "Users delete own AI chat" ON public.ai_chat_messages
  FOR DELETE TO authenticated USING (user_id = (SELECT auth.uid()));

REVOKE ALL ON public.ai_chat_messages FROM anon;
GRANT SELECT, INSERT, DELETE ON public.ai_chat_messages TO authenticated;

-- Keep the latest 10 messages per user and document.
CREATE OR REPLACE FUNCTION public.trim_ai_chat_messages()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  DELETE FROM public.ai_chat_messages m
  WHERE m.user_id = NEW.user_id
    AND m.document_id = NEW.document_id
    AND m.seq < (
      SELECT min(k.seq) FROM (
        SELECT seq FROM public.ai_chat_messages
        WHERE user_id = NEW.user_id AND document_id = NEW.document_id
        ORDER BY seq DESC
        LIMIT 10
      ) k
    );
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.trim_ai_chat_messages() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS ai_chat_messages_keep_latest_10 ON public.ai_chat_messages;
CREATE TRIGGER ai_chat_messages_keep_latest_10
  AFTER INSERT ON public.ai_chat_messages
  FOR EACH ROW EXECUTE FUNCTION public.trim_ai_chat_messages();
