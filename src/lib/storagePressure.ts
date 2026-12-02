import { storageGet, storageSet, storageRemove } from '@/lib/storage';

// The cache keys this module may prune (equal to KEYS.DRAWINGS, KEYS.PAGE_IMAGES
// and KEYS.BLANK_PAGES; a test keeps them in step). Kept literal so this module
// only depends on the storage functions.
export const CACHE_KEYS = {
  DRAWINGS: 'studysync_drawings',
  PAGE_IMAGES: 'studysync_page_images',
  BLANK_PAGES: 'studysync_blankpages',
} as const;
const KEYS = CACHE_KEYS;

/**
 * localStorage is small (about 5 MB on iPad Safari) and drawings are stored as
 * full-page PNG data URLs, so it fills up quickly. Two kinds of data live there:
 *
 * - caches of pages already saved to the cloud (drawings, page images, blank pages), which
 *   can always be fetched again, and
 * - work that is not in the cloud yet (outbox writes, recovery snapshots).
 *
 * When a write does not fit, the caches give up the pages that are already in
 * the cloud so unsynced work has room. Pages still waiting to sync (listed in
 * each cache's `_pending` key) are never dropped.
 */

const pendingOf = (cacheKey: string) => new Set(storageGet<string[]>(`${cacheKey}_pending`) ?? []);

/** KEYS.DRAWINGS: { "<docId>:<page>": dataUrl } */
function pruneDrawings(value: unknown): Record<string, unknown> {
  const pending = pendingOf(KEYS.DRAWINGS);
  return Object.fromEntries(Object.entries((value ?? {}) as Record<string, unknown>).filter(([key]) => pending.has(key)));
}

/** KEYS.PAGE_IMAGES: { "<docId>": { "<page>": images[] } } */
function prunePageImages(value: unknown): Record<string, unknown> {
  const pending = pendingOf(KEYS.PAGE_IMAGES);
  const out: Record<string, Record<string, unknown>> = {};
  for (const [docId, pages] of Object.entries((value ?? {}) as Record<string, Record<string, unknown>>)) {
    const kept = Object.fromEntries(Object.entries(pages ?? {}).filter(([page]) => pending.has(`${docId}:${page}`)));
    if (Object.keys(kept).length) out[docId] = kept;
  }
  return out;
}

/** KEYS.BLANK_PAGES: [{ documentId, canvasData, ... }]; pending lists document ids. */
function pruneBlankPages(value: unknown): unknown[] {
  const pending = pendingOf(KEYS.BLANK_PAGES);
  return ((value ?? []) as { documentId?: string }[]).filter((page) => page?.documentId !== undefined && pending.has(page.documentId));
}

const pruners: Record<string, (value: unknown) => object> = {
  [KEYS.DRAWINGS]: pruneDrawings,
  [KEYS.PAGE_IMAGES]: prunePageImages,
  [KEYS.BLANK_PAGES]: pruneBlankPages,
};

/** Drop cached pages that are already in the cloud. Returns true if anything was freed. */
export function freeLocalStorage(): boolean {
  let freed = false;
  for (const [key, prune] of Object.entries(pruners)) {
    const current = storageGet<unknown>(key);
    if (!current) continue;
    const pruned = prune(current);
    if (JSON.stringify(pruned).length >= JSON.stringify(current).length) continue;
    // Replacing with a smaller value normally fits; if not, remove first.
    if (storageSet(key, pruned) || (storageRemove(key) && storageSet(key, pruned))) freed = true;
  }
  return freed;
}

/** storageSet that frees cloud-synced cache pages and retries once when storage is full. */
export function storageSetWithRelief<T>(key: string, value: T): boolean {
  if (storageSet(key, value)) return true;
  if (!freeLocalStorage()) return false;
  return storageSet(key, value);
}

/**
 * Write a cache (drawings, page images, blank pages). If the whole cache no longer fits,
 * keep only the pages still waiting to sync: the rest load from the cloud.
 * A cache write never fails the edit that caused it.
 */
export function writeCache<T extends object>(key: string, value: T): void {
  if (storageSetWithRelief(key, value)) return;
  const prune = pruners[key];
  if (prune) storageSet(key, prune(value));
}
