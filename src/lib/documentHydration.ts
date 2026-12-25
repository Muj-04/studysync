import { KEYS, storageGet } from '@/lib/storage';
import { admitDocumentCollection, withholdDocumentCollection } from '@/lib/documentOutbox';
import type { DocumentCollection, DocumentReadBatch } from '@/lib/supabase/documentCollections';

const current = new Map<string, symbol>();
/** Page keys of one document that this browser holds a cached copy of. */
function cachedPages(doc: string, collection: DocumentCollection): Map<string, unknown> {
  const pages = new Map<string, unknown>();
  if (collection === 'drawings' || collection === 'text_notes') {
    const stored = storageGet<Record<string, unknown>>(collection === 'drawings' ? KEYS.DRAWINGS : KEYS.TEXT_NOTES) ?? {};
    for (const [key, value] of Object.entries(stored)) if (key.startsWith(`${doc}:`)) pages.set(key.slice(doc.length + 1), value);
  } else if (collection === 'page_image_annotations') {
    for (const [key, value] of Object.entries(storageGet<Record<string, Record<string, unknown>>>(KEYS.PAGE_IMAGES)?.[doc] ?? {})) pages.set(key, value);
  }
  return pages;
}
const isEmpty = (value: unknown) => value == null || value === '' || (Array.isArray(value) && value.length === 0);
/** A fetch is not an adopted editor snapshot until every required read succeeds. */
export function beginDocumentHydration(owner: string, doc: string, collections: DocumentCollection[]): DocumentReadBatch & { complete(): boolean; cancel(): void } {
  const token = Symbol();
  const pending: { collection: DocumentCollection; rows: Record<string, unknown>[]; observe: () => void; revisions?: Record<string, unknown> }[] = [];
  let active = true;
  const key = (collection: string) => JSON.stringify([owner, doc, collection]);
  for (const collection of collections) {
    current.set(key(collection), token);
    const pages = collection === 'blank_pages' || collection === 'bookmarks' ? [''] : [...cachedPages(doc, collection).keys()];
    for (const page of pages) withholdDocumentCollection(owner, doc, collection, page);
  }
  return {
    accept(collection, rows, observe, revisions) { if (active) pending.push({ collection, rows, observe, revisions }); },
    cancel() { active = false; pending.length = 0; },
    /** True when every collection of this read was certified. */
    complete() {
      if (!active) return false;
      active = false;
      // A collection that was never read (its fetch gave up early) leaves the
      // read uncertified: nothing may be compared with it.
      const accepted = new Set(pending.map(entry => entry.collection));
      let certified = collections.every(collection => accepted.has(collection));
      for (const { collection, rows, observe, revisions } of pending) {
        if (current.get(key(collection)) !== token) { certified = false; continue; }
        // Cached pages the cloud has no rows for are retained by the UI. One
        // that the cloud once held (its revision is above 0) was removed on
        // another device: it has not adopted the empty remote scope and stays
        // recovery-only.
        let pages: string[] = [];
        if (collection === 'drawings') pages = rows.filter(row => Boolean(row.canvas_data)).map(row => String(row.page_key));
        else if (collection === 'text_notes') pages = rows.map(row => String(row.page_key));
        else if (collection === 'page_image_annotations') pages = rows.map(row => String(row.page_number));
        else if (collection === 'blank_pages') pages = [''];
        // Bookmarks are one list per document and the workspace merges cached
        // local-only marks into it, so the next save carries them. Holding the
        // scope back here blocked every later bookmark save for the document.
        else if (collection === 'bookmarks') pages = [''];
        // Two kinds of cached page have nothing in the cloud to lose and are
        // admitted as well. Kept out, every later edit of them was queued as
        // "blocked" and could never be sent:
        // - the cloud scope was never written (no revision): the cached page
        //   is work that has not been uploaded yet, and a save made on
        //   revision 0 is refused by the server if anything arrived meanwhile;
        // - the cached page is itself empty (the last note on it was deleted),
        //   so it already agrees with the empty cloud scope.
        const present = new Set(pages);
        for (const [page, value] of cachedPages(doc, collection)) {
          if (present.has(page)) continue;
          const neverWritten = revisions !== undefined && Number(revisions[page] ?? 0) === 0;
          if (neverWritten || isEmpty(value)) pages.push(page);
        }
        for (const page of pages) admitDocumentCollection(owner, doc, collection, page);
        observe();
      }
      pending.length = 0;
      return certified;
    },
  };
}
