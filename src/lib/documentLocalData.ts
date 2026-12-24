import { KEYS, storageGet, storageSet } from './storage';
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

/**
 * Drop this browser's cached annotations for one document, together with the
 * lists that mark them as not yet synced. The PDF, the document entry, voice
 * notes, zoom and reading position stay. The next page load shows the cloud
 * copy of the document.
 *
 * Used when the user discards unsaved changes. Before, "Discard" removed the
 * queued saves only: the discarded edits stayed on screen, and their pages
 * stayed marked as unsynced, so they could never be saved again.
 */
export function discardLocalDocumentEdits(docId: string) {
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

/** Remove only this document's local data; other documents remain untouched. */
export async function deleteLocalDocument(docId: string, retainSource = false) {
  if (!retainSource) await deletePdfBlob(docId);
  discardLocalDocumentEdits(docId);
  const voiceNotes = storageGet<Array<{ documentId: string }>>(KEYS.VOICE_NOTES) ?? [];
  storageSet(KEYS.VOICE_NOTES, voiceNotes.filter((value) => value.documentId !== docId));
  const zoom = storageGet<Record<string, unknown>>(KEYS.ZOOM) ?? {};
  delete zoom[docId];
  storageSet(KEYS.ZOOM, zoom);
  const map = storageGet<Record<string, string>>(KEYS.DOC_MAP) ?? {};
  storageSet(KEYS.DOC_MAP, Object.fromEntries(Object.entries(map).filter(([, id]) => id !== docId)));
  if (storageGet<{ docId: string }>(KEYS.SESSION)?.docId === docId) storageSet(KEYS.SESSION, null);
}
