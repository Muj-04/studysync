import { storageSetWithRelief, writeCache } from '@/lib/storagePressure';
import { retainDocumentSnapshot, releaseDocumentSnapshot, stableJson } from '@/lib/documentRecovery';
import { markDocumentCollectionEdited, resolveEditedDocumentScope } from '@/lib/documentOutbox';
import { useState, useCallback, useRef, useEffect } from 'react';
import { storageGet, storageSet, KEYS } from '@/lib/storage';
import { createClient } from '@/lib/supabase/client';
import { savePageImages as dbSavePageImages, fetchAllPageImages } from '@/lib/supabase/db';
import { createDocumentSaveQueue } from '@/lib/persistence/documentSaveQueue';
import type { PDFPageImage } from '@/types';

type PageImagesMap = Record<number, PDFPageImage[]>;

export function usePDFPageImages(expectedOwner?: string | null) {
  const [allPageImages, setAllPageImages] = useState<Record<string, PageImagesMap>>({});
  const imagesRef = useRef<Record<string, PageImagesMap>>({});
  const pendingPages = useRef(new Set<string>());
  const editedPages = useRef(new Set<string>());
  const pendingKey = `${KEYS.PAGE_IMAGES}_pending`;
  // What each page ("docId:page") held before this tab's unsaved edits to it
  // (as stable JSON): the cached copy at page load, then whatever the cloud
  // last sent or confirmed. A page not listed had no images.
  const base = useRef(new Map<string, string>());
  // Cloud copies taken over by seedPageImages, until the render that shows
  // them. Only then do they count as what later edits build on: an edit that
  // arrives before that render was made on the older copy.
  const adopted = useRef(new Map<string, string>());
  useEffect(() => {
    for (const [pageKey, text] of adopted.current) {
      if (!pendingPages.current.has(pageKey) && !editedPages.current.has(pageKey)) base.current.set(pageKey, text);
    }
    adopted.current.clear();
  }, [allPageImages]);
  useEffect(() => {
    pendingPages.current = new Set(storageGet<string[]>(pendingKey) ?? []);
    const stored = storageGet<Record<string, PageImagesMap>>(KEYS.PAGE_IMAGES) ?? {};
    base.current = new Map(Object.entries(stored).flatMap(([docId, pages]) =>
      Object.entries(pages ?? {}).map(([page, images]): [string, string] => [`${docId}:${page}`, stableJson(images ?? [])])));
  }, [pendingKey]);
  const [saves] = useState(() => createDocumentSaveQueue((error) => {
    console.warn('[PageImages] remote save failed; local images retained:', error);
  }));
  useEffect(() => () => saves.clear(), [saves]);
  const userIdRef = useRef<string | null>(null);

  const ensureUserId = useCallback(async () => {
    if (userIdRef.current !== null) return userIdRef.current;
    const { data: { user } } = await createClient().auth.getUser();
    userIdRef.current = user?.id ?? null;
    return userIdRef.current;
  }, []);

  const previousOwner = useRef(expectedOwner);
  useEffect(() => {
    if (previousOwner.current && previousOwner.current !== expectedOwner) {
      imagesRef.current = {}; pendingPages.current.clear(); editedPages.current.clear(); base.current.clear(); adopted.current.clear(); saves.clear(); userIdRef.current = expectedOwner ?? null;
      // An account transition clears the visible cache; owner recovery remains separate.
      setAllPageImages({});
    }
    previousOwner.current = expectedOwner;
  }, [expectedOwner, saves]);

  useEffect(() => {
    if (!expectedOwner) return;
    for (const key of storageGet<string[]>(pendingKey) ?? []) {
      const split = key.indexOf(':');
      if (split >= 0) markDocumentCollectionEdited(expectedOwner, key.slice(0, split), 'page_image_annotations', key.slice(split + 1));
    }
  }, [expectedOwner, pendingKey]);

  const getPageImages = useCallback((docId: string, pageNumber: number): PDFPageImage[] => {
    return allPageImages[docId]?.[pageNumber] ?? [];
  }, [allPageImages]);

  const setPageImages = useCallback((docId: string, pageNumber: number, images: PDFPageImage[]) => {
    retainDocumentSnapshot(expectedOwner ?? userIdRef.current, docId, `page_images:${pageNumber}`, images);
    const ownerAtEdit = expectedOwner ?? userIdRef.current;
    const docMap = { ...(imagesRef.current[docId] ?? {}), [pageNumber]: images };
    imagesRef.current = { ...imagesRef.current, [docId]: docMap };
    setAllPageImages(imagesRef.current);
    // Mark the page as waiting to sync BEFORE caching it: when storage is full
    // the cache keeps only pending pages, so this page must already be listed.
    const pageKey = `${docId}:${pageNumber}`;
    pendingPages.current.add(pageKey);
    editedPages.current.add(pageKey);
    storageSetWithRelief(pendingKey, [...pendingPages.current]);
    const stored = storageGet<Record<string, PageImagesMap>>(KEYS.PAGE_IMAGES) ?? {};
    writeCache(KEYS.PAGE_IMAGES, { ...stored, [docId]: docMap });
    saves.schedule(docId, String(pageNumber), async (isCurrent) => {
      // The account the workspace resolved is enough to queue the save; this
      // hook's own sign-in check fails offline, and the save was then skipped
      // without a trace.
      const uid = ownerAtEdit ?? await ensureUserId();
      if (!uid || !isCurrent()) return;
      await dbSavePageImages(docId, pageNumber, images, ownerAtEdit ?? uid);
      // The server has these exact images; a later edit keeps its own capture.
      releaseDocumentSnapshot(ownerAtEdit ?? uid, docId, `page_images:${pageNumber}`, images);
      base.current.set(pageKey, stableJson(images));
      // A superseded/cancelled save must not acknowledge a later edit or mount.
      if (!isCurrent() || storageGet(pendingKey) === null) return;
      pendingPages.current.delete(pageKey);
      storageSet(pendingKey, [...pendingPages.current]);
    });
  }, [ensureUserId, saves, pendingKey, expectedOwner]);

  const seedPageImages = useCallback((docId: string, remote: Record<number, PDFPageImage[]>) => {
    // Load from localStorage first
    const stored = storageGet<Record<string, PageImagesMap>>(KEYS.PAGE_IMAGES) ?? {};
    // In-memory edits also win if browser storage is unavailable or full.
    const local = { ...(stored[docId] ?? {}), ...(imagesRef.current[docId] ?? {}) };
    const merged: PageImagesMap = { ...local };
    for (const [k, v] of Object.entries(remote)) {
      const pageKey = `${docId}:${k}`;
      if (!pendingPages.current.has(pageKey) && !editedPages.current.has(pageKey)) {
        merged[Number(k)] = v;
        // Clean pages take the cloud copy (see `adopted` for when it counts as the base).
        adopted.current.set(pageKey, stableJson(v ?? []));
      }
    }
    const hasRemote = Object.keys(remote).length > 0;
    const existing = imagesRef.current[docId] ?? {};
    if (hasRemote || Object.keys(existing).join(',') !== Object.keys(merged).join(',')) {
      imagesRef.current = { ...imagesRef.current, [docId]: merged };
      setAllPageImages(imagesRef.current);
    }
    if (hasRemote) {
      const stored2 = storageGet<Record<string, PageImagesMap>>(KEYS.PAGE_IMAGES) ?? {};
      writeCache(KEYS.PAGE_IMAGES, { ...stored2, [docId]: merged });
    }
  }, []);

  const loadLocalPageImages = useCallback((docId: string) => {
    const stored = storageGet<Record<string, PageImagesMap>>(KEYS.PAGE_IMAGES) ?? {};
    const local = stored[docId];
    if (!local) return;
    if (imagesRef.current[docId]) return;
    imagesRef.current = { ...imagesRef.current, [docId]: local };
    setAllPageImages(imagesRef.current);
  }, []);

  const deletePageImage = useCallback((docId: string, pageNumber: number, imageId: string) => {
    const images = imagesRef.current[docId]?.[pageNumber] ?? [];
    setPageImages(docId, pageNumber, images.filter((image) => image.id !== imageId));
  }, [setPageImages]);

  const removePageImagesForDocument = useCallback((docId: string) => {
    saves.cancelDocument(docId);
    for (const key of pendingPages.current) {
      if (key.startsWith(`${docId}:`)) pendingPages.current.delete(key);
    }
    storageSet(pendingKey, [...pendingPages.current]);
    const next = { ...imagesRef.current };
    delete next[docId];
    imagesRef.current = next;
    setAllPageImages(next);
    const stored = storageGet<Record<string, unknown>>(KEYS.PAGE_IMAGES) ?? {};
    delete stored[docId];
    writeCache(KEYS.PAGE_IMAGES, stored);
  }, [saves, pendingKey]);

  /**
   * Call right after a cloud read of the document was certified, with the
   * page images it returned. Pages edited before their cloud version was known
   * cannot be saved on their own; each is compared with the read and settled,
   * saved again with a version, or left for the "changes weren't saved" panel
   * (see resolveEditedDocumentScope).
   */
  const reconcilePageImages = useCallback((docId: string, remote: Record<number, PDFPageImage[]>) => {
    const owner = expectedOwner ?? userIdRef.current;
    if (!owner) return;
    const prefix = `${docId}:`;
    let settled = false;
    for (const pageKey of new Set([...pendingPages.current, ...editedPages.current])) {
      if (!pageKey.startsWith(prefix)) continue;
      const page = Number(pageKey.slice(prefix.length));
      if (!Number.isFinite(page)) continue;
      const mine = imagesRef.current[docId]?.[page] ?? [];
      const mineJson = stableJson(mine);
      const theirsJson = stableJson(remote[page] ?? []);
      const relation = mineJson === theirsJson ? 'same' : (base.current.get(pageKey) ?? '[]') === theirsJson ? 'derived' : theirsJson === '[]' ? 'absent' : 'differs';
      let outcome: ReturnType<typeof resolveEditedDocumentScope>;
      try { outcome = resolveEditedDocumentScope(owner, docId, 'page_image_annotations', String(page), relation); }
      catch (error) { console.warn('[PageImages] could not check unsynced page:', error); continue; }
      if (outcome === 'settled') {
        pendingPages.current.delete(pageKey); editedPages.current.delete(pageKey);
        base.current.set(pageKey, mineJson);
        releaseDocumentSnapshot(owner, docId, `page_images:${page}`, mine);
        settled = true;
      } else if (outcome === 'resend') {
        setPageImages(docId, page, mine);
      }
    }
    if (settled && storageGet(pendingKey) !== null) storageSet(pendingKey, [...pendingPages.current]);
  }, [expectedOwner, pendingKey, setPageImages]);

  return { getPageImages, setPageImages, seedPageImages, loadLocalPageImages, deletePageImage, removePageImagesForDocument, reconcilePageImages, allPageImages, fetchAllPageImages };
}
