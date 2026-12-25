-- Account deletion clears the last internal traces of the account.
--
-- The deletion test (tests/account-deletion.test.cjs) fills an account with
-- every kind of data, deletes it and searches the whole database for the
-- user's id. It found three internal tables, readable by no user, that still
-- held it afterwards:
--   - public.document_lifetimes: one marker per deleted document;
--   - public.document_owner_epochs: a change counter per account;
--   - recording_private.operations: the work list that removes audio files
--     from storage, including the title the user gave each recording.
--
-- delete_user_account now clears them. The only rows that may stay for a
-- short time are recording rows whose audio file is still in storage: the
-- worker needs them to remove the file, and complete_recording_cleanup now
-- removes such a row once the file is gone and the owner no longer exists.
--
-- Both functions are otherwise unchanged from the baseline. Signatures and
-- grants are the same (CREATE OR REPLACE keeps the existing grants).

CREATE OR REPLACE FUNCTION public.delete_user_account(p_user_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := p_user_id;
  v_hosted_room_ids uuid[];
  v_post_ids uuid[];
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' OR v_uid IS NULL THEN
    RAISE EXCEPTION 'service role required' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
    INTO v_hosted_room_ids
    FROM public.study_rooms
   WHERE host_user_id = v_uid;

  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
    INTO v_post_ids
    FROM public.community_posts
   WHERE user_id = v_uid;

  -- Rooms hosted by this account are owned spaces and are deleted together.
  DELETE FROM public.room_document_events
   WHERE user_id = v_uid OR room_id = ANY(v_hosted_room_ids);
  DELETE FROM public.room_invitations
   WHERE inviter_id = v_uid OR invitee_id = v_uid OR room_id = ANY(v_hosted_room_ids);
  DELETE FROM public.room_voice_notes
   WHERE user_id = v_uid OR room_id = ANY(v_hosted_room_ids);
  DELETE FROM public.room_strokes
   WHERE user_id = v_uid OR room_id = ANY(v_hosted_room_ids);
  DELETE FROM public.room_drawings
   WHERE room_id = ANY(v_hosted_room_ids);
  DELETE FROM public.room_blank_pages
   WHERE room_id = ANY(v_hosted_room_ids);
  UPDATE public.room_blank_pages
     SET created_by = NULL
   WHERE created_by = v_uid;
  DELETE FROM public.room_members
   WHERE user_id = v_uid OR room_id = ANY(v_hosted_room_ids);
  DELETE FROM public.study_rooms
   WHERE id = ANY(v_hosted_room_ids);

  -- Community content authored by the user is removed. Reactions/comments on
  -- a deleted post must also go because their parent content no longer exists.
  DELETE FROM public.post_likes
   WHERE user_id = v_uid OR post_id = ANY(v_post_ids);
  DELETE FROM public.post_comments
   WHERE user_id = v_uid OR post_id = ANY(v_post_ids);
  DELETE FROM public.community_posts WHERE user_id = v_uid;
  DELETE FROM public.follows WHERE follower_id = v_uid OR following_id = v_uid;

  -- Remove both sides of conversations involving the deleted identity. This
  -- avoids retaining recipient identifiers and satisfies auth-user FKs.
  DELETE FROM public.direct_messages
   WHERE sender_id = v_uid OR recipient_id = v_uid;
  DELETE FROM public.friendships WHERE requester_id = v_uid OR receiver_id = v_uid;
  DELETE FROM public.notifications
   WHERE user_id = v_uid
      OR data->>'sender_id' = v_uid::text
      OR data->>'requester_id' = v_uid::text
      OR data->>'inviter_id' = v_uid::text;

  DELETE FROM public.document_favorites WHERE user_id = v_uid;
  DELETE FROM public.document_tags WHERE user_id = v_uid;
  DELETE FROM public.study_sessions WHERE user_id = v_uid;
  DELETE FROM public.session_state WHERE user_id = v_uid;
  DELETE FROM public.page_image_annotations WHERE user_id = v_uid;
  DELETE FROM public.blank_pages WHERE user_id = v_uid;
  DELETE FROM public.bookmarks WHERE user_id = v_uid;
  DELETE FROM public.key_terms WHERE user_id = v_uid;
  DELETE FROM public.drawings WHERE user_id = v_uid;
  DELETE FROM public.text_notes WHERE user_id = v_uid;
  DELETE FROM public.voice_notes WHERE user_id = v_uid;
  DELETE FROM public.flashcards WHERE user_id = v_uid;
  DELETE FROM public.flashcard_decks WHERE user_id = v_uid;
  DELETE FROM public.documents WHERE user_id = v_uid;

  -- Internal bookkeeping that no user can read, and that has no foreign key to
  -- the account. The per-document markers stop an offline device from bringing
  -- a deleted document back; with the account gone nobody can write documents
  -- under this id any more, so they have no purpose left.
  DELETE FROM public.document_collection_receipts WHERE user_id = v_uid;
  DELETE FROM public.document_collection_revisions WHERE user_id = v_uid;
  DELETE FROM public.document_lifetimes WHERE user_id = v_uid;
  DELETE FROM public.document_owner_epochs WHERE user_id = v_uid;

  -- The recording work list. A row whose audio is confirmed gone from storage
  -- (the same test the worker uses) is finished: remove it. A row whose audio
  -- is still there is kept so the worker can remove the file, but without the
  -- title the user typed; complete_recording_cleanup removes it afterwards.
  DELETE FROM recording_private.operations o
   WHERE o.owner_id = v_uid
     AND (o.object_path IS NULL OR NOT EXISTS (
           SELECT 1 FROM storage.objects s
            WHERE s.bucket_id = 'voice-notes' AND s.name = o.object_path));
  UPDATE recording_private.operations SET title = NULL WHERE owner_id = v_uid AND title IS NOT NULL;

  DELETE FROM public.user_preferences WHERE user_id = v_uid;
  DELETE FROM public.user_settings WHERE user_id = v_uid;
  DELETE FROM public.active_sessions WHERE user_id = v_uid;
  DELETE FROM public.ai_usage WHERE user_id = v_uid;
  DELETE FROM public.referrals WHERE referrer_id = v_uid OR referred_id = v_uid;
  DELETE FROM public.subscriptions WHERE user_id = v_uid;
  DELETE FROM public.profiles WHERE id = v_uid;

  DELETE FROM auth.users WHERE id = v_uid;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.complete_recording_cleanup(p_id uuid, p_lease uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
 PERFORM public.prepare_recording_cleanup(p_id,p_lease);
 IF EXISTS(SELECT 1 FROM storage.objects s JOIN recording_private.operations o ON o.object_path=s.name WHERE s.bucket_id='voice-notes' AND o.id=p_id) THEN RAISE EXCEPTION 'Recording object removal is not confirmed'; END IF;
 UPDATE recording_private.operations SET state='deleted',lease_token=NULL,lease_until=NULL,updated_at=now(),last_error=NULL WHERE id=p_id;
 -- The 'deleted' row is kept so that a late upload for the same note is
 -- refused. Once the owner's account is gone nobody can upload for it, and
 -- the row would only keep the id of a deleted account.
 DELETE FROM recording_private.operations o WHERE o.id=p_id AND NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=o.owner_id);
END$function$
;

-- Traces left by accounts that were deleted before this change.
DELETE FROM public.document_collection_receipts r WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = r.user_id);
DELETE FROM public.document_collection_revisions r WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = r.user_id);
DELETE FROM public.document_lifetimes l WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = l.user_id);
DELETE FROM public.document_owner_epochs e WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = e.user_id);
DELETE FROM recording_private.operations o
 WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = o.owner_id)
   AND (o.object_path IS NULL OR NOT EXISTS (
         SELECT 1 FROM storage.objects s
          WHERE s.bucket_id = 'voice-notes' AND s.name = o.object_path));
UPDATE recording_private.operations o SET title = NULL
 WHERE o.title IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = o.owner_id);
