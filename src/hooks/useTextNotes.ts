'use client';
import { retainDocumentSnapshot, releaseDocumentSnapshot, stableJson } from '@/lib/documentRecovery';
import { markDocumentCollectionEdited, resolveEditedDocumentScope } from '@/lib/documentOutbox';
import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import type { TextNote } from '@/types';
import { KEYS, storageGet, storageSet } from '@/lib/storage';
import { saveTextNotes } from '@/lib/supabase/db';

type NotesByPage = Record<string, TextNote[]>;

/** Hydrate before saving; keep local notes available when a remote write fails. */
/** One page's notes as comparable text. The cloud returns a page's notes in no particular order. */
function comparable(pageNotes: TextNote[]): string {
  return stableJson([...pageNotes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
}

export function useTextNotes(userId: string | null) {
  const [notes, setNotes] = useState<NotesByPage>({});
  const [ready, setReady] = useState(false);
  const notesRef = useRef<NotesByPage>({});
  const previous = useRef<NotesByPage>({});
  const pending = useRef<NotesByPage>({});
  const pendingOwner = useRef<string | null>(null);
  const inFlight = useRef<Record<string, TextNote[]>>({});
  const seeded = useRef(new WeakSet<TextNote[]>());
  const editedPages = useRef(new Set<string>());
  // What each page held before this tab's unsaved edits to it (as stable
  // JSON): the cached copy at page load, then whatever the cloud last sent or
  // confirmed. A page not listed was empty.
  const base = useRef<Record<string, string>>({});

  const send = useCallback((key: string, pageNotes: TextNote[], owner: string) => {
    const separator = key.indexOf(':');
    if (separator < 0) return;
    const pendingKey = `${KEYS.TEXT_NOTES}_pending_${encodeURIComponent(owner)}`;
    inFlight.current[key] = pageNotes;
    void saveTextNotes(key.slice(0, separator), key.slice(separator + 1), pageNotes, owner)
      .then(() => {
        base.current[key] = comparable(pageNotes);
        const stored = storageGet<NotesByPage>(pendingKey) ?? {};
        if (JSON.stringify(stored[key]) === JSON.stringify(pageNotes)) {
          delete stored[key];
          storageSet(pendingKey, stored);
        }
        if (pending.current[key] === pageNotes) delete pending.current[key];
        releaseDocumentSnapshot(owner, key.slice(0, separator), `text_notes:${key.slice(separator + 1)}`, pageNotes);
      })
      .catch((error: unknown) => {
        console.error('Text notes could not be synced; local copy retained', error);
      })
      .finally(() => {
        if (inFlight.current[key] === pageNotes) delete inFlight.current[key];
      });
  }, []);

  const seedNotes = useCallback((remote: NotesByPage) => {
    for (const pageNotes of Object.values(remote)) seeded.current.add(pageNotes);
    setNotes((local) => {
      const merged = { ...local };
      for (const [key, pageNotes] of Object.entries(remote)) {
        // Cloud refreshes clean cached pages. Pending edits (including restored
        // failures) and edits made during this mount keep their local snapshot.
        const changedBeforeEffect = local[key] !== previous.current[key];
        if (pending.current[key] || editedPages.current.has(key) || changedBeforeEffect) continue;
        merged[key] = pageNotes;
        base.current[key] = comparable(pageNotes);
      }
      notesRef.current = merged;
      return merged;
    });
  }, []);

  useEffect(() => {
    // Browser storage is restored after hydration to keep server/client markup consistent.
    const stored = storageGet<NotesByPage>(KEYS.TEXT_NOTES) ?? {};
    previous.current = stored;
    notesRef.current = stored;
    base.current = Object.fromEntries(Object.entries(stored).map(([key, pageNotes]) => [key, comparable(pageNotes)]));
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNotes(stored);
    setReady(true);
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (pendingOwner.current && pendingOwner.current !== userId) {
      previous.current = {}; notesRef.current = {}; pending.current = {}; inFlight.current = {}; base.current = {};
      editedPages.current.clear(); pendingOwner.current = userId;
      setNotes({});
      return;
    }
    storageSet(KEYS.TEXT_NOTES, notes);
    const pendingKey = `${KEYS.TEXT_NOTES}_pending_${encodeURIComponent(userId ?? '')}`;
    if (userId && pendingOwner.current !== userId) {
      const storedPending = storageGet<NotesByPage>(pendingKey) ?? {};
      pending.current = {
        // The main local snapshot is written first and may be newer if the
        // browser closed before the outbox update completed.
        ...Object.fromEntries(Object.keys(storedPending).filter((key) => key in notes).map((key) => [key, notes[key]])),
        ...(pendingOwner.current === null ? pending.current : {}),
      };
      // Replayed edits also belong to this mount: their save may finish before
      // a hydration read carrying the older cloud snapshot returns.
      for (const key of Object.keys(pending.current)) {
        editedPages.current.add(key);
        const split = key.indexOf(':');
        if (split >= 0) markDocumentCollectionEdited(userId, key.slice(0, split), 'text_notes', key.slice(split + 1));
      }
      pendingOwner.current = userId;
      inFlight.current = {};
    }
    for (const [key, pageNotes] of Object.entries(notes)) {
      if (previous.current[key] === pageNotes || seeded.current.has(pageNotes)) continue;
      const split = key.indexOf(':');
      if (split >= 0) retainDocumentSnapshot(userId, key.slice(0, split), `text_notes:${key.slice(split + 1)}`, pageNotes);
      editedPages.current.add(key);
      pending.current[key] = pageNotes;
    }
    previous.current = notes;
    if (!userId) return;
    for (const key of Object.keys(pending.current)) {
      if (!(key in notes)) delete pending.current[key];
    }
    // Restored snapshots are clean. Only edits (including failed offline writes)
    // belong in the outbox, so opening an old device cannot replace cloud data.
    storageSet(pendingKey, pending.current);
    for (const [key, pageNotes] of Object.entries(pending.current)) {
      if (inFlight.current[key] === pageNotes) continue;
      send(key, pageNotes, userId);
    }
  }, [notes, ready, userId, send]);

  const editNotes = useCallback((update: SetStateAction<NotesByPage>) => {
    const next = typeof update === 'function' ? update(notesRef.current) : update;
    for (const [key, pageNotes] of Object.entries(next)) {
      if (notesRef.current[key] === pageNotes) continue;
      const separator = key.indexOf(':');
      if (separator >= 0) retainDocumentSnapshot(userId, key.slice(0, separator), `text_notes:${key.slice(separator + 1)}`, pageNotes);
    }
    notesRef.current = next;
    setNotes(next);
  }, [userId]);

  /**
   * Call right after a cloud read of the document was certified, with the
   * notes it returned (keys "docId:page"). Pages edited before their cloud
   * version was known cannot be saved on their own; each is compared with the
   * read and settled, saved again with a version, or left for the "changes
   * weren't saved" panel (see resolveEditedDocumentScope).
   */
  const reconcileNotes = useCallback((documentId: string, remote: NotesByPage) => {
    if (!userId) return;
    const prefix = `${documentId}:`;
    let settled = false;
    for (const key of new Set([...Object.keys(pending.current), ...editedPages.current])) {
      if (!key.startsWith(prefix)) continue;
      const mine = notesRef.current[key] ?? [];
      const mineJson = comparable(mine);
      const theirsJson = comparable(remote[key] ?? []);
      const relation = mineJson === theirsJson ? 'same' : (base.current[key] ?? '[]') === theirsJson ? 'derived' : theirsJson === '[]' ? 'absent' : 'differs';
      let outcome: ReturnType<typeof resolveEditedDocumentScope>;
      try { outcome = resolveEditedDocumentScope(userId, documentId, 'text_notes', key.slice(prefix.length), relation); }
      catch (error) { console.warn('Could not check unsynced text notes', error); continue; }
      if (outcome === 'settled') {
        delete pending.current[key]; editedPages.current.delete(key);
        base.current[key] = mineJson;
        releaseDocumentSnapshot(userId, documentId, `text_notes:${key.slice(prefix.length)}`, mine);
        settled = true;
      } else if (outcome === 'resend') {
        pending.current[key] = mine;
        send(key, mine, userId);
      }
    }
    if (settled) {
      const pendingKey = `${KEYS.TEXT_NOTES}_pending_${encodeURIComponent(userId)}`;
      if (storageGet(pendingKey) !== null) storageSet(pendingKey, pending.current);
    }
  }, [userId, send]);

  return [notes, editNotes, seedNotes, reconcileNotes] as const;
}
