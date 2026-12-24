import { storageSetWithRelief, writeCache } from '@/lib/storagePressure';
import { retainDocumentSnapshot, releaseDocumentSnapshot } from '@/lib/documentRecovery';
import { markDocumentCollectionEdited, resolveEditedDocumentScope } from '@/lib/documentOutbox';
import { drawingExtends } from '@/lib/vectorDrawing';
import { useClientReady } from './useClientReady';
import { useState, useCallback, useEffect, useRef } from 'react';
import { storageGet, storageSet, KEYS } from '@/lib/storage';
import { createClient } from '@/lib/supabase/client';
import { saveDrawing as dbSaveDrawing, deleteAllDrawings as dbDeleteAllDrawings } from '@/lib/supabase/db';

export function usePDFDrawings(expectedOwner?: string | null) {
  const [drawings, setDrawings] = useState<Record<string, string>>({});
  const userIdRef = useRef<string | null>(null);
  const mounted = useRef(true);
  const pendingKeys = useRef(new Set<string>());
  const editedKeys = useRef(new Set<string>());
  const versions = useRef(new Map<string, number>());
  const pendingStorageKey = `${KEYS.DRAWINGS}_pending`;
  // Latest drawings, for callbacks that run after a render (reconcileDrawings).
  const drawingsRef = useRef<Record<string, string>>({});
  useEffect(() => { drawingsRef.current = drawings; }, [drawings]);
  // What each page held before this tab's unsaved edits to it: the cached copy
  // at page load, then whatever the cloud last sent or confirmed. A page not
  // listed was empty.
  const baseRef = useRef(new Map<string, string>());

  const previousOwner = useRef(expectedOwner);
  const markPending = useCallback((keys: string[]) => {
    const ownerAtEdit = expectedOwner ?? userIdRef.current;
    const edits = keys.map((key) => {
      const version = (versions.current.get(key) ?? 0) + 1;
      versions.current.set(key, version);
      pendingKeys.current.add(key);
      editedKeys.current.add(key);
      return { key, version };
    });
    storageSetWithRelief(pendingStorageKey, [...pendingKeys.current]);
    return () => {
      // A previous workspace must not acknowledge edits from a later mount/account.
      // (The account is the one the workspace passed in. Comparing with this
      // hook's own sign-in check left the marker in place whenever that check
      // had failed, for example offline.)
      const ownerNow = expectedOwner !== undefined ? previousOwner.current : userIdRef.current;
      if (!mounted.current || (expectedOwner !== undefined && ownerNow !== ownerAtEdit) || storageGet(pendingStorageKey) === null) return;
      for (const { key, version } of edits) {
        if (versions.current.get(key) === version) pendingKeys.current.delete(key);
      }
      storageSet(pendingStorageKey, [...pendingKeys.current]);
    };
  }, [pendingStorageKey, expectedOwner]);

  useEffect(() => {
    if (previousOwner.current && previousOwner.current !== expectedOwner) {
      pendingKeys.current.clear(); editedKeys.current.clear(); versions.current.clear(); baseRef.current.clear(); userIdRef.current = expectedOwner ?? null;
      // An account transition clears the visible cache; owner recovery remains separate.
      setDrawings({});
    }
    previousOwner.current = expectedOwner;
  }, [expectedOwner]);

  useEffect(() => {
    if (!expectedOwner) return;
    for (const key of storageGet<string[]>(pendingStorageKey) ?? []) {
      const split = key.indexOf(':');
      if (split >= 0) markDocumentCollectionEdited(expectedOwner, key.slice(0, split), 'drawings', key.slice(split + 1));
    }
  }, [expectedOwner, pendingStorageKey]);

  const clientReady = useClientReady();
  const [restored, setRestored] = useState(false);
  if (clientReady && !restored) {
    setRestored(true);
    const stored = storageGet<Record<string, string>>(KEYS.DRAWINGS);
    if (stored && Object.keys(stored).length > 0) setDrawings(stored);
  }

  useEffect(() => {
    pendingKeys.current = new Set(storageGet<string[]>(pendingStorageKey) ?? []);
    baseRef.current = new Map(Object.entries(storageGet<Record<string, string>>(KEYS.DRAWINGS) ?? {}));
    mounted.current = true;
    createClient().auth.getUser().then(({ data: { user } }) => {
      if (mounted.current) userIdRef.current = user?.id ?? null;
    });
    return () => { mounted.current = false; };
  }, [pendingStorageKey]);

  const getDrawing = useCallback(
    (documentId: string, page: number): string | undefined =>
      drawings[`${documentId}:${page}`],
    [drawings],
  );

  const saveDrawing = useCallback((documentId: string, page: number | string, data: string) => {
    // The account the workspace resolved (it falls back to the session stored
    // on this device) is enough to queue a save. Waiting for this hook's own
    // sign-in check dropped every stroke made while that check was failing
    // or still on its way: nothing was queued, so nothing was ever sent.
    const owner = expectedOwner ?? userIdRef.current;
    const key = `${documentId}:${page}`;
    retainDocumentSnapshot(owner, documentId, `drawing:${page}`, data);
    const acknowledge = markPending([key]);
    setDrawings((prev) => {
      const next = { ...prev, [key]: data };
      writeCache(KEYS.DRAWINGS, next);
      return next;
    });
    if (owner) {
      void dbSaveDrawing(documentId, String(page), data, owner).then(() => {
        acknowledge();
        releaseDocumentSnapshot(owner, documentId, `drawing:${page}`, data);
        baseRef.current.set(key, data);
      }).catch((error: unknown) => {
        console.warn('[Drawings] remote save failed; local drawing retained:', error);
      });
    }
  }, [markPending, expectedOwner]);

  // Called once per document open to seed Supabase drawings into local state.
  // Keep unsynced work across reloads and edits made while this fetch was pending.
  // Clean pages can still receive newer cloud drawings.
  const seedDrawings = useCallback((remoteDrawings: Record<string, string>) => {
    if (Object.keys(remoteDrawings).length === 0) return;
    console.log('[StudySync] seedDrawings called, remote keys:', Object.keys(remoteDrawings));
    const clean = ([key]: [string, string]) => {
      const documentClear = `${key.slice(0, key.indexOf(':'))}:*`;
      return !pendingKeys.current.has(key) && !editedKeys.current.has(key)
        && !pendingKeys.current.has(documentClear) && !editedKeys.current.has(documentClear);
    };
    // Clean pages take the cloud copy, which is then what later edits build on.
    for (const [key, data] of Object.entries(remoteDrawings).filter(clean)) baseRef.current.set(key, data);
    setDrawings((prev) => {
      const incoming = Object.fromEntries(Object.entries(remoteDrawings).filter(clean));
      const merged = { ...prev, ...incoming };
      const hasUpdates = Object.keys(incoming).some((k) => prev[k] !== incoming[k]);
      console.log('[StudySync] seedDrawings hasUpdates:', hasUpdates);
      if (!hasUpdates) return prev;
      writeCache(KEYS.DRAWINGS, merged);
      return merged;
    });
  }, []);

  const clearAllDrawings = useCallback((documentId: string) => {
    const prefix = `${documentId}:`;
    const stored = storageGet<Record<string, string>>(KEYS.DRAWINGS) ?? {};
    const keys = new Set([...Object.keys(stored), ...pendingKeys.current, ...editedKeys.current]);
    // Include pages that an in-flight initial fetch has not hydrated yet.
    keys.add(`${documentId}:*`);
    const acknowledge = markPending([...keys].filter((key) => key.startsWith(prefix)));
    setDrawings((prev) => {
      const prefix = `${documentId}:`;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (!k.startsWith(prefix)) next[k] = v;
      }
      writeCache(KEYS.DRAWINGS, next);
      return next;
    });
    if (expectedOwner ?? userIdRef.current) {
      void dbDeleteAllDrawings(documentId).then(() => {
        for (const key of baseRef.current.keys()) if (key.startsWith(prefix)) baseRef.current.delete(key);
        acknowledge();
      }).catch((error: unknown) => {
        console.warn('[Drawings] remote clear failed; local deletion retained:', error);
      });
    }
  }, [markPending, expectedOwner]);

  /**
   * Call right after a cloud read of the document was certified, with the
   * drawings it returned (keys "docId:page").
   *
   * Pages edited before their cloud version was known cannot be saved on
   * their own (see resolveEditedDocumentScope). That covers pages whose save
   * was not confirmed before an earlier page load ended, and pages drawn on
   * while the document was still loading. Each is compared with the read:
   * identical → nothing is unsynced, the marker goes; built on what the read
   * returned → saved again, now with a version; anything else is left for the
   * "changes weren't saved" panel.
   */
  const reconcileDrawings = useCallback((documentId: string, remoteDrawings: Record<string, string>) => {
    const owner = expectedOwner ?? userIdRef.current;
    if (!owner) return;
    const prefix = `${documentId}:`;
    // A "clear all" still on its way decides every page of the document.
    if (pendingKeys.current.has(`${prefix}*`) || editedKeys.current.has(`${prefix}*`)) return;
    let settled = false;
    for (const key of new Set([...pendingKeys.current, ...editedKeys.current])) {
      if (!key.startsWith(prefix)) continue;
      const page = key.slice(prefix.length);
      const mine = drawingsRef.current[key] ?? '';
      const theirs = remoteDrawings[key] ?? '';
      const relation = mine === theirs ? 'same'
        : (baseRef.current.get(key) ?? '') === theirs || drawingExtends(mine, theirs) ? 'derived' : theirs === '' ? 'absent' : 'differs';
      let outcome: ReturnType<typeof resolveEditedDocumentScope>;
      try { outcome = resolveEditedDocumentScope(owner, documentId, 'drawings', page, relation); }
      catch (error) { console.warn('[Drawings] could not check unsynced page:', error); continue; }
      if (outcome === 'settled') {
        pendingKeys.current.delete(key); editedKeys.current.delete(key);
        baseRef.current.set(key, mine);
        releaseDocumentSnapshot(owner, documentId, `drawing:${page}`, mine);
        settled = true;
      } else if (outcome === 'resend') {
        saveDrawing(documentId, page, mine);
      }
    }
    if (settled && storageGet(pendingStorageKey) !== null) storageSet(pendingStorageKey, [...pendingKeys.current]);
  }, [expectedOwner, pendingStorageKey, saveDrawing]);

  return { getDrawing, saveDrawing, seedDrawings, clearAllDrawings, reconcileDrawings };
}
