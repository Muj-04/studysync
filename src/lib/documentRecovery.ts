import { KEYS, storageGet, storageKeys, storageRemove } from '@/lib/storage';
import { storageSetWithRelief } from '@/lib/storagePressure';
import { listDocumentWrites, cancelDocumentWrites, discardDocumentWrites, markDocumentCollectionEdited } from '@/lib/documentOutbox';

export interface LocalDocumentRecovery { ownerId: string; documentId: string; name: string; updatedAt: number; snapshots: Record<string, unknown>; alternatives: Snapshot[] }
interface Snapshot { ownerId: string; documentId: string; kind: string; value: unknown; name?: string; updatedAt: number }
const prefix = 'studysync_document_recovery_';
const tab = crypto.randomUUID();
const memory = new Map<string, Snapshot>();
// Snapshot keys that did not fit in localStorage: this tab's memory is their only copy.
const memoryOnly = new Set<string>();
/** True while some of this owner's safety copies exist only in this tab's memory. */
export function hasMemoryOnlyRecovery(ownerId: string): boolean {
  const p = recoveryKey(ownerId);
  return [...memoryOnly].some(k => k.startsWith(p));
}
const listeners = new Set<() => void>();
export const subscribeDocumentRecovery = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const recoveryKey = (owner: string) => `${prefix}${encodeURIComponent(owner)}:`;
export function listLocalDocumentRecovery(ownerId: string): LocalDocumentRecovery[] {
  const snapshots = new Map<string, Snapshot>();
  for (const key of storageKeys(recoveryKey(ownerId))) {
    const value = storageGet<Snapshot>(key);
    if (!value || value.ownerId !== ownerId || !value.documentId || !value.kind) throw new Error('Local recovery data is unreadable. Preserve browser data before retrying.');
    snapshots.set(key, value);
  }
  for (const [key, value] of memory) if (value.ownerId === ownerId) snapshots.set(key, value);
  const entries = new Map<string, LocalDocumentRecovery>();
  for (const value of [...snapshots.values()].sort((a, b) => a.updatedAt - b.updatedAt)) {
    let entry = entries.get(value.documentId);
    if (!entry) { entry = { ownerId, documentId: value.documentId, name: value.name ?? 'Recovered document', updatedAt: value.updatedAt, snapshots: {}, alternatives: [] }; entries.set(value.documentId, entry); }
    entry.snapshots[value.kind] = value.value;
    entry.alternatives.push(value);
    entry.updatedAt = value.updatedAt;
    if (value.name) entry.name = value.name;
  }
  return [...entries.values()];
}
/** Each tab owns its keys; another tab cannot erase retained sibling snapshots. */
export function retainDocumentSnapshot(ownerId: string | null, documentId: string, kind: string, value: unknown, name?: string, captureId = tab): void {
  if (!ownerId) return;
  // Capture precedes debounced persistence. A racing hydration read must not
  // give these local rows a revision belonging to content the view will reject.
  if (kind.startsWith('drawing:')) markDocumentCollectionEdited(ownerId, documentId, 'drawings', kind.slice(8));
  if (kind.startsWith('text_notes:')) markDocumentCollectionEdited(ownerId, documentId, 'text_notes', kind.slice(11));
  if (kind.startsWith('page_images:')) markDocumentCollectionEdited(ownerId, documentId, 'page_image_annotations', kind.slice(12));
  if (kind === 'blank_pages') markDocumentCollectionEdited(ownerId, documentId, 'blank_pages');
  if (kind === KEYS.BOOKMARKS) markDocumentCollectionEdited(ownerId, documentId, 'bookmarks');
  if (kind === KEYS.KEY_TERMS) markDocumentCollectionEdited(ownerId, documentId, 'key_terms');
  const key = `${recoveryKey(ownerId)}${encodeURIComponent(documentId)}:${encodeURIComponent(kind)}:${captureId}`;
  const snapshot = { ownerId, documentId, kind, value: JSON.parse(JSON.stringify(value)), name, updatedAt: Date.now() };
  memory.set(key, snapshot);
  // A safety copy that does not fit stays in memory. It must never stop the
  // edit itself (or its upload): callers save to the cloud right after this.
  if (storageSetWithRelief(key, snapshot)) memoryOnly.delete(key);
  else memoryOnly.add(key);
  for (const listener of listeners) listener();
}
/** Key order-independent JSON, so a server row equals the local value it came from. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .filter(k => (value as Record<string, unknown>)[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
function dropSnapshot(key: string): void {
  memory.delete(key);
  memoryOnly.delete(key);
  storageRemove(key);
}
/**
 * The server confirmed a write: drop this tab's capture of exactly that value.
 * A newer edit made while the save was in flight keeps its snapshot.
 */
export function releaseDocumentSnapshot(ownerId: string | null | undefined, documentId: string, kind: string, value: unknown, captureId = tab): void {
  if (!ownerId) return;
  // Releasing is housekeeping after a successful save: it must never turn
  // that save into a failure. If it cannot run, the capture simply stays.
  try {
    const key = `${recoveryKey(ownerId)}${encodeURIComponent(documentId)}:${encodeURIComponent(kind)}:${captureId}`;
    const current = memory.get(key) ?? storageGet<Snapshot>(key);
    if (!current || stableJson(current.value) !== stableJson(value)) return;
    dropSnapshot(key);
  } catch { return; }
  for (const listener of listeners) listener();
}
/**
 * Captures from earlier page loads cannot be released by their tab. When the
 * server copy read back for a kind is identical to a capture, nothing would be
 * lost by dropping it. `confirmed` lists kinds whose existence alone is proof
 * (the document registration for `source`). Anything that differs is kept.
 */
export function reconcileDocumentRecovery(ownerId: string | null | undefined, documentId: string, remote: Record<string, unknown>, confirmed: string[] = []): number {
  if (!ownerId) return 0;
  let dropped = 0;
  try {
    const docPrefix = `${recoveryKey(ownerId)}${encodeURIComponent(documentId)}:`;
    const keys = new Set([...storageKeys(docPrefix), ...[...memory.keys()].filter(k => k.startsWith(docPrefix))]);
    for (const key of keys) {
      const snapshot = memory.get(key) ?? storageGet<Snapshot>(key);
      if (!snapshot || snapshot.documentId !== documentId) continue;
      const same = confirmed.includes(snapshot.kind)
        || (Object.prototype.hasOwnProperty.call(remote, snapshot.kind) && stableJson(remote[snapshot.kind]) === stableJson(snapshot.value));
      if (!same) continue;
      dropSnapshot(key);
      dropped++;
    }
  } catch { /* housekeeping only: anything not dropped stays recoverable */ }
  if (dropped) for (const listener of listeners) listener();
  return dropped;
}
export function preserveDocumentBeforeRemoval(ownerId: string, documentId: string, name: string): void {
  // Removing the document leaves its recovery copies as the only record of
  // unsaved work, so they must be on disk, not only in this tab's memory.
  const docPrefix = `${recoveryKey(ownerId)}${encodeURIComponent(documentId)}:`;
  if ([...memoryOnly].some(k => k.startsWith(docPrefix))) {
    throw new Error('Recovery storage is full. Free up space or export your work before removing this document.');
  }
  const retained = listLocalDocumentRecovery(ownerId).find(entry => entry.documentId === documentId)?.alternatives ?? [];
  const capture = (kind: string, value: unknown) => {
    // Missing caches after logout are not acknowledged user edits. Repeated
    // detection must not replace a previous archive with an empty snapshot.
    if (value == null || (typeof value === 'object' && Object.keys(value).length === 0)) return;
    const serialized = JSON.stringify(value);
    if (retained.some(entry => entry.kind === kind && JSON.stringify(entry.value) === serialized)) return;
    const captureId = crypto.randomUUID();
    retainDocumentSnapshot(ownerId, documentId, kind, value, name, captureId);
    // Removal destroys the original, so this copy must survive a reload:
    // refuse to go on if it only fits in memory.
    if (memoryOnly.has(`${recoveryKey(ownerId)}${encodeURIComponent(documentId)}:${encodeURIComponent(kind)}:${captureId}`)) {
      throw new Error('Recovery storage is full. Free up space or export your work before removing this document.');
    }
  };
  const byPage = [KEYS.DRAWINGS, KEYS.TEXT_NOTES];
  for (const key of byPage) {
    const stored = storageGet<Record<string, unknown>>(key) ?? {};
    capture(key, Object.fromEntries(Object.entries(stored).filter(([page]) => page.startsWith(`${documentId}:`))));
  }
  for (const key of [KEYS.BLANK_PAGES, KEYS.VOICE_NOTES]) {
    capture(key, (storageGet<Array<{ documentId: string; audioDataUrl?: unknown; audioUrl?: unknown; audioBlob?: unknown }>>(key) ?? []).filter(item => item.documentId === documentId).map(item => { if (key !== KEYS.VOICE_NOTES) return item; const { audioUrl, audioBlob, ...metadata } = item; void audioUrl; void audioBlob; return metadata; }));
  }
  for (const key of [KEYS.PAGE_IMAGES, KEYS.KEY_TERMS, KEYS.BOOKMARKS]) {
    capture(key, storageGet<Record<string, unknown>>(key)?.[documentId] ?? null);
  }
  cancelDocumentWrites(ownerId, documentId, 'Original document removed. Export or create a new recovery copy.');
}
export function recoveryDocumentIds(ownerId: string): string[] {
  return [...new Set([...listLocalDocumentRecovery(ownerId).map(entry => entry.documentId), ...listDocumentWrites(ownerId).map(entry => entry.documentId)])];
}
/** Permanently drop everything this browser kept for one document (after the user confirms). */
export function discardDocumentRecovery(ownerId: string, documentId: string): void {
  const docPrefix = `${recoveryKey(ownerId)}${encodeURIComponent(documentId)}:`;
  for (const k of storageKeys(docPrefix)) {
    if (!storageRemove(k)) throw new Error('Could not discard unsaved changes from this browser.');
  }
  for (const k of [...memory.keys()]) if (k.startsWith(docPrefix)) { memory.delete(k); memoryOnly.delete(k); }
  discardDocumentWrites(ownerId, documentId);
  for (const listener of listeners) listener();
}
