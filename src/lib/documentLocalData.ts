import { storageKeys, KEYS, storageGet, storageSet } from './storage';
import { deletePdfBlob } from './pdfStore';

export function deletePendingDocumentNotes(docId: string) {
  if (typeof localStorage === 'undefined') return;
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(`${KEYS.TEXT_NOTES}_pending_`)) continue;
    const notes = storageGet<Record<string, unknown>>(key) ?? {};
    storageSet(key, Object.fromEntries(Object.entries(notes).filter(([id]) => !id.startsWith(`${docId}:`))));
  }
}

/** Every cached annotation of one document and its "unsynced" markers. */
function purgeLocalAnnotations(docId: string) {
  deletePendingDocumentNotes(docId);
  const drawingPendingKey = `${KEYS.DRAWINGS}_pending`;
  const drawingPending = storageGet<string[]>(drawingPendingKey);
  if (drawingPending) storageSet(drawingPendingKey, drawingPending.filter((key) => !key.startsWith(`${docId}:`)));
  const blankPendingKey = `${KEYS.BLANK_PAGES}_pending`;
  const blankPending = storageGet<string[]>(blankPendingKey);
  if (blankPending) storageSet(blankPendingKey, blankPending.filter((id) => id !== docId));
  for (const key of [KEYS.DRAWINGS, KEYS.TEXT_NOTES, KEYS.PAGE_IMAGES]) {
    const values = storageGet<Record<string, unknown>>(key) ?? {};
    storageSet(key, Object.fromEntries(Object.entries(values).filter(([id]) => id !== docId && !id.startsWith(`${docId}:`))));
  }
  const blankPages = storageGet<Array<{ documentId: string }>>(KEYS.BLANK_PAGES) ?? [];
  storageSet(KEYS.BLANK_PAGES, blankPages.filter((value) => value.documentId !== docId));
  for (const key of [KEYS.BOOKMARKS, KEYS.KEY_TERMS]) {
    const values = storageGet<Record<string, unknown>>(key) ?? {};
    delete values[docId];
    storageSet(key, values);
  }
  const pendingImagesKey = `${KEYS.PAGE_IMAGES}_pending`;
  const pendingImages = storageGet<string[]>(pendingImagesKey);
  if (pendingImages) storageSet(pendingImagesKey, pendingImages.filter((key) => !key.startsWith(`${docId}:`)));
}


/** A queued save that is being discarded: which collection and page it was for. */
export type DiscardedScope = { collection: string; pageKey: string };

/**
 * Drop this browser's copy of one document's UNSYNCED annotations: the pages
 * its "unsynced" lists name and the pages of the queued saves being discarded,
 * together with those lists. Pages that are merely cached stay. The next page
 * load shows the cloud copy of what was dropped.
 *
 * Used when the user discards unsaved changes. Before, "Discard" removed the
 * queued saves only: the discarded edits stayed on screen, and their pages
 * stayed marked as unsynced, so they could never be saved again.
 */
export function discardLocalDocumentEdits(docId: string, queued: DiscardedScope[] = []) {
  const prefix = `${docId}:`;
  const queuedPages = (collection: string) => queued.filter((scope) => scope.collection === collection).map((scope) => scope.pageKey);

  const drawingPendingKey = `${KEYS.DRAWINGS}_pending`;
  const drawingPending = storageGet<string[]>(drawingPendingKey) ?? [];
  const drawingPages = new Set([...drawingPending.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)), ...queuedPages('drawings')]);
  if (drawingPages.size > 0) {
    const everyPage = drawingPages.has('*'); // an unconfirmed "clear all"
    const drawings = storageGet<Record<string, string>>(KEYS.DRAWINGS) ?? {};
    storageSet(KEYS.DRAWINGS, Object.fromEntries(Object.entries(drawings)
      .filter(([key]) => !key.startsWith(prefix) || !(everyPage || drawingPages.has(key.slice(prefix.length))))));
    storageSet(drawingPendingKey, drawingPending.filter((key) => !key.startsWith(prefix)));
  }

  const notePages = new Set(queuedPages('text_notes'));
  for (const key of storageKeys(`${KEYS.TEXT_NOTES}_pending_`)) {
    const pending = storageGet<Record<string, unknown>>(key) ?? {};
    const mine = Object.keys(pending).filter((id) => id.startsWith(prefix));
    if (mine.length === 0) continue;
    for (const id of mine) notePages.add(id.slice(prefix.length));
    storageSet(key, Object.fromEntries(Object.entries(pending).filter(([id]) => !id.startsWith(prefix))));
  }
  if (notePages.size > 0) {
    const notes = storageGet<Record<string, unknown>>(KEYS.TEXT_NOTES) ?? {};
    storageSet(KEYS.TEXT_NOTES, Object.fromEntries(Object.entries(notes)
      .filter(([key]) => !key.startsWith(prefix) || !notePages.has(key.slice(prefix.length)))));
  }

  const blankPendingKey = `${KEYS.BLANK_PAGES}_pending`;
  const blankPending = storageGet<string[]>(blankPendingKey) ?? [];
  if (blankPending.includes(docId) || queuedPages('blank_pages').length > 0) {
    const blankPages = storageGet<Array<{ documentId: string }>>(KEYS.BLANK_PAGES) ?? [];
    storageSet(KEYS.BLANK_PAGES, blankPages.filter((page) => page.documentId !== docId));
    storageSet(blankPendingKey, blankPending.filter((id) => id !== docId));
  }

  const imagePendingKey = `${KEYS.PAGE_IMAGES}_pending`;
  const imagePending = storageGet<string[]>(imagePendingKey) ?? [];
  const imagePages = new Set([...imagePending.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)), ...queuedPages('page_image_annotations')]);
  if (imagePages.size > 0) {
    const images = storageGet<Record<string, Record<string, unknown>>>(KEYS.PAGE_IMAGES) ?? {};
    const kept = Object.fromEntries(Object.entries(images[docId] ?? {}).filter(([page]) => !imagePages.has(page)));
    if (Object.keys(kept).length > 0) images[docId] = kept; else delete images[docId];
    storageSet(KEYS.PAGE_IMAGES, images);
    storageSet(imagePendingKey, imagePending.filter((key) => !key.startsWith(prefix)));
  }

  // Bookmarks are one list per document; the workspace would send cached
  // local-only marks again with the next save.
  if (queuedPages('bookmarks').length > 0) {
    const bookmarks = storageGet<Record<string, unknown>>(KEYS.BOOKMARKS) ?? {};
    delete bookmarks[docId];
    storageSet(KEYS.BOOKMARKS, bookmarks);
  }
}

/** Remove only this document's local data; other documents remain untouched. */
export async function deleteLocalDocument(docId: string, retainSource = false) {
  if (!retainSource) await deletePdfBlob(docId);
  purgeLocalAnnotations(docId);
  const voiceNotes = storageGet<Array<{ documentId: string }>>(KEYS.VOICE_NOTES) ?? [];
  storageSet(KEYS.VOICE_NOTES, voiceNotes.filter((value) => value.documentId !== docId));
  const zoom = storageGet<Record<string, unknown>>(KEYS.ZOOM) ?? {};
  delete zoom[docId];
  storageSet(KEYS.ZOOM, zoom);
  const map = storageGet<Record<string, string>>(KEYS.DOC_MAP) ?? {};
  storageSet(KEYS.DOC_MAP, Object.fromEntries(Object.entries(map).filter(([, id]) => id !== docId)));
  if (storageGet<{ docId: string }>(KEYS.SESSION)?.docId === docId) storageSet(KEYS.SESSION, null);
}
