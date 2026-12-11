import { storageGet as diskGet, storageKeys as diskKeys, storageRemove as diskRemove } from '@/lib/storage';
import { storageSetWithRelief } from '@/lib/storagePressure';

export interface DocumentScope {
  ownerId: string; documentId: string; generation: string; collection: string; pageKey: string;
}
export interface DocumentWrite extends DocumentScope {
  writeId: string; writerId?: string; expectedRevision: number | null; rows: unknown[];
  status: 'pending' | 'conflict' | 'blocked'; error?: string; createdAt: number;
}
const prefix = 'studysync_document_outbox_';
// Writes that did not fit in localStorage (it is small on iPad Safari) are kept
// here for the life of the tab. They are still sent to the server; they only
// lose the reload-survival that localStorage gives. Reads see both layers.
const memoryOnly = new Map<string, unknown>();
function storageGet<T>(k: string): T | null {
  return memoryOnly.has(k) ? memoryOnly.get(k) as T : diskGet<T>(k);
}
function storageKeys(p: string): string[] {
  return [...new Set([...diskKeys(p), ...[...memoryOnly.keys()].filter(k => k.startsWith(p))])];
}
function storageRemove(k: string): boolean {
  memoryOnly.delete(k);
  return diskRemove(k);
}
function storageSet(k: string, value: unknown): boolean {
  if (storageSetWithRelief(k, value)) { memoryOnly.delete(k); return true; }
  memoryOnly.set(k, JSON.parse(JSON.stringify(value)));
  return true;
}
/** True while some unsynced work for this owner exists only in this tab's memory. */
export function hasMemoryOnlyDocumentWrites(ownerId: string): boolean {
  const p = `${prefix}${encodeURIComponent(ownerId)}:write:`;
  return [...memoryOnly.keys()].some(k => k.startsWith(p) && !k.endsWith(':attempt'));
}
const active = new Map<string, Promise<void>>();
// Writes being sent right now. A newer save may replace a queued write for the
// same page, but never one already on its way to the server.
const inFlight = new Set<string>();
export function markDocumentWriteInFlight(writeId: string): void { inFlight.add(writeId); }
export function releaseDocumentWriteInFlight(writeId: string): void { inFlight.delete(writeId); }
// Revisions belong to the editor that observed them, not the shared browser.
const writerId = crypto.randomUUID();
const observedRevisions = new Map<string, number>();
const editedScopes = new Set<string>();
const collectionSnapshots = new Map<string, { generation: string; revisions: Record<string, number> }>();
export function observeDocumentCollectionSnapshot(scope: DocumentScope, revisions: Record<string, number>): void {
  collectionSnapshots.set(JSON.stringify([scope.ownerId, scope.documentId, scope.collection]), { generation: scope.generation, revisions: { ...revisions } });
}
const withheldScopes = new Set<string>();
export function withholdDocumentCollection(owner: string, doc: string, collection: string, page: string): void {
  withheldScopes.add(editKey(owner, doc, collection, page));
}
export function admitDocumentCollection(owner: string, doc: string, collection: string, page: string): void {
  withheldScopes.delete(editKey(owner, doc, collection, page));
}
const editKey = (owner: string, doc: string, collection: string, page: string) => JSON.stringify([owner, doc, collection, page]);
export function markDocumentCollectionEdited(owner: string, doc: string, collection: string, page = ''): void {
  const edited = editKey(owner, doc, collection, page);
  if (editedScopes.has(edited)) return;
  const snapshot = collectionSnapshots.get(JSON.stringify([owner, doc, collection]));
  if (snapshot && !withheldScopes.has(edited)) {
    const scope = { ownerId: owner, documentId: doc, collection, pageKey: page, generation: snapshot.generation };
    if (!observedRevisions.has(scopeKey(scope))) observedRevisions.set(scopeKey(scope), snapshot.revisions[page] ?? 0);
  }
  editedScopes.add(edited);
}
const listeners = new Set<() => void>();
export const subscribeDocumentOutbox = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const notify = () => { for (const listener of listeners) listener(); };
/** Generation used for edits queued before the document's cloud generation is known. */
export const UNKNOWN_GENERATION = 'unknown';
function key(owner: string) { return `${prefix}${encodeURIComponent(owner)}:`; }
function scopeKey(scope: DocumentScope) { return JSON.stringify([scope.ownerId, scope.documentId, scope.generation, scope.collection, scope.pageKey]); }
function entryKey(entry: DocumentWrite) { return `${key(entry.ownerId)}write:${entry.writeId}`; }
function baselineKey(scope: DocumentScope) { return `${key(scope.ownerId)}baseline:${scopeKey(scope)}`; }
function cancelledKey(owner: string, doc: string) { return `${key(owner)}cancelled:${encodeURIComponent(doc)}`; }
function persist(key: string, value: unknown) {
  storageSet(key, value); // falls back to memory, never blocks the save
  notify();
}
export function observeDocumentCollection(scope: DocumentScope, revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid document revision');
  if (withheldScopes.has(editKey(scope.ownerId, scope.documentId, scope.collection, scope.pageKey))) return;
  // Hydration hooks retain edited views even when a later cloud read succeeds.
  if (editedScopes.has(editKey(scope.ownerId, scope.documentId, scope.collection, scope.pageKey))
    || editedScopes.has(editKey(scope.ownerId, scope.documentId, scope.collection, '*'))) return;
  persist(baselineKey(scope), revision);
  observedRevisions.set(scopeKey(scope), revision);
}
/**
 * For views that merge the cloud read with their local edits (bookmarks: remote
 * list plus local-only marks) and then save the merged result. Saving that
 * merge cannot drop anything the server holds, so the scope may take the
 * revision of the read it merged, even though it was edited while loading.
 * Returns false when no committed read for the scope is known.
 */
export function adoptMergedDocumentRevision(owner: string, doc: string, collection: string, page = ''): boolean {
  const snapshot = collectionSnapshots.get(JSON.stringify([owner, doc, collection]));
  if (!snapshot || withheldScopes.has(editKey(owner, doc, collection, page))) return false;
  const scope = { ownerId: owner, documentId: doc, collection, pageKey: page, generation: snapshot.generation };
  const revision = Number(snapshot.revisions[page] ?? 0);
  if (!Number.isSafeInteger(revision) || revision < 0) return false;
  persist(baselineKey(scope), revision);
  observedRevisions.set(scopeKey(scope), revision);
  return true;
}
export function listDocumentWrites(ownerId: string): DocumentWrite[] {
  return storageKeys(`${key(ownerId)}write:`).filter(key => !key.endsWith(':attempt')).map(key => {
    const entry = storageGet<DocumentWrite>(key);
    if (!entry || entry.ownerId !== ownerId || !entry.writeId || !Array.isArray(entry.rows) || !entry.documentId || !entry.generation) {
      throw new Error('Recovery storage contains unreadable work. Keep browser data and export before retrying.');
    }
    return entry;
  }).sort((a, b) => a.createdAt - b.createdAt || a.writeId.localeCompare(b.writeId))
    .map(entry => { const reason = storageGet<string>(cancelledKey(ownerId, entry.documentId)); return reason ? { ...entry, status: 'conflict' as const, error: reason } : entry; });
}
export function nextDocumentWrite(scope: DocumentScope): DocumentWrite | undefined {
  return listDocumentWrites(scope.ownerId).find(entry => scopeKey(entry) === scopeKey(scope));
}
export function stageDocumentWrite(scope: DocumentScope, rows: unknown[]): DocumentWrite {
  if (!scope.ownerId || !scope.documentId || !scope.generation) throw new Error('Document ownership and generation are required');
  markDocumentCollectionEdited(scope.ownerId, scope.documentId, scope.collection, scope.pageKey);
  const writes = listDocumentWrites(scope.ownerId);
  // A blocked write never reached the server; it must not pass its missing
  // baseline (or its blocked status) on to newer writes.
  const predecessor = [...writes].reverse().find(entry => scopeKey(entry) === scopeKey(scope) && entry.writerId === writerId && entry.status !== 'blocked');
  const revision = predecessor ? predecessor.expectedRevision : withheldScopes.has(editKey(scope.ownerId, scope.documentId, scope.collection, scope.pageKey)) ? null : observedRevisions.get(scopeKey(scope)) ?? null;
  if (revision !== null && !storageGet(cancelledKey(scope.ownerId, scope.documentId))) {
    // Every write replaces the whole scope, so this one supersedes older
    // blocked writes for it. Left in place they sat at the head of the queue
    // and stopped every later save for the scope.
    for (const stale of writes) {
      if (stale.status !== 'blocked') continue;
      // Also edits queued before the document was registered: they carry the
      // placeholder generation 'unknown', so they never match the real scope
      // and would otherwise stay blocked (and show as unsaved) for good.
      const sameScope = scopeKey(stale) === scopeKey(scope)
        || (stale.generation === UNKNOWN_GENERATION && scopeKey({ ...stale, generation: scope.generation }) === scopeKey(scope));
      if (!sameScope) continue;
      storageRemove(`${entryKey(stale)}:attempt`);
      storageRemove(entryKey(stale));
    }
  }
  const entry: DocumentWrite = {
    ...scope, writeId: crypto.randomUUID(), writerId, expectedRevision: revision,
    rows: JSON.parse(JSON.stringify(rows)), createdAt: Math.max(Date.now(), (writes.at(-1)?.createdAt ?? 0) + 1),
    status: storageGet(cancelledKey(scope.ownerId, scope.documentId)) ? 'conflict' : predecessor?.status ?? (revision === null ? 'blocked' : 'pending'),
    ...(revision === null ? { error: 'No observed cloud revision. Export or create a recovery copy.' } : {}),
  };
  persist(entryKey(entry), entry);
  // Every write replaces its whole scope, so this one makes older queued writes
  // from this editor for the same scope redundant: sending them would only
  // repeat work (one upload per pen stroke). Drop those not yet being sent.
  // This entry already carries their baseline, so nothing is lost; other
  // tabs' writes and writes needing recovery are left alone.
  if (entry.status === 'pending') {
    let carriedError: string | undefined;
    for (const older of writes) {
      if (older.status !== 'pending' || older.writerId !== writerId || inFlight.has(older.writeId) || scopeKey(older) !== scopeKey(entry)) continue;
      if (older.error !== undefined) carriedError = older.error;
      storageRemove(`${entryKey(older)}:attempt`);
      storageRemove(entryKey(older));
    }
    // Keep a failed send visible (offline, server error) until a send succeeds,
    // instead of hiding it each time a newer stroke replaces the failed write.
    if (carriedError !== undefined && entry.error === undefined) { entry.error = carriedError; persist(entryKey(entry), entry); }
    notify();
  }
  return entry;
}
export function acknowledgeDocumentWrite(entry: DocumentWrite, revision: number): void {
  const writes = listDocumentWrites(entry.ownerId);
  const index = writes.findIndex(write => write.writeId === entry.writeId);
  if (index < 0 || writes[index].status !== 'pending') return;
  if (writes.slice(0, index).some(write => scopeKey(write) === scopeKey(entry))) return;
  // Individual keys prevent two tabs staging unrelated writes from losing one
  // another's payload. Concurrent revision changes still fail server CAS safely.
  for (const successor of writes.slice(index + 1)) {
    if (scopeKey(successor) === scopeKey(entry) && entry.writerId && successor.writerId === entry.writerId && successor.status === 'pending') {
      persist(entryKey(successor), { ...successor, expectedRevision: revision });
    }
  }
  persist(baselineKey(entry), revision);
  if (entry.writerId === writerId) observedRevisions.set(scopeKey(entry), revision);
  if (!storageRemove(entryKey(entry))) throw new Error('Recovery storage acknowledgement failed');
  notify();
}

export function failDocumentWrite(entry: DocumentWrite, error: unknown, terminal = false): void {
  for (const pending of listDocumentWrites(entry.ownerId)) {
    if (pending.writeId === entry.writeId || (terminal && scopeKey(pending) === scopeKey(entry))) {
      pending.error = error instanceof Error ? error.message : String(error);
      if (terminal) pending.status = 'conflict';
      persist(entryKey(pending), pending);
    }
  }
}
export function isDocumentRecoveryOnly(ownerId: string, documentId: string): boolean {
  return storageGet<string>(cancelledKey(ownerId, documentId)) !== null;
}
/** The user chose to throw away unsynced work for one document: drop its queued writes,
 *  their retry markers and its recovery-only flag. Returns how many writes were removed. */
export function discardDocumentWrites(ownerId: string, documentId: string): number {
  const writeKeys = storageKeys(`${key(ownerId)}write:`).filter(k => !k.endsWith(':attempt'));
  let removed = 0;
  for (const k of writeKeys) {
    const entry = storageGet<DocumentWrite>(k);
    if (!entry || entry.ownerId !== ownerId || entry.documentId !== documentId) continue;
    storageRemove(`${k}:attempt`);
    if (!storageRemove(k)) throw new Error('Could not discard unsaved changes from this browser.');
    removed++;
  }
  storageRemove(cancelledKey(ownerId, documentId));
  notify();
  return removed;
}
export function cancelDocumentWrites(ownerId: string, documentId: string, reason: string): void {
  persist(cancelledKey(ownerId, documentId), reason);
}

/** One bounded owner pass. Executors send the frozen entry and return its revision. */
/**
 * Edits made before the document was registered were queued with the
 * placeholder generation 'unknown'. Once this tab has read the collection
 * (so its real generation and revisions are known), give them the real
 * generation so the normal rule below can send them (empty scope) or mark
 * them as a conflict. Every write replaces its whole scope, so only the
 * newest one per document, collection and page is kept.
 */
function adoptRegisteredGeneration(ownerId: string): void {
  const newest = new Map<string, DocumentWrite>();
  for (const entry of listDocumentWrites(ownerId)) {
    if (entry.status !== 'blocked' || entry.generation !== UNKNOWN_GENERATION || entry.expectedRevision !== null) continue;
    const snapshot = collectionSnapshots.get(JSON.stringify([entry.ownerId, entry.documentId, entry.collection]));
    if (!snapshot || withheldScopes.has(editKey(entry.ownerId, entry.documentId, entry.collection, entry.pageKey))) continue;
    const slot = JSON.stringify([entry.documentId, entry.collection, entry.pageKey]);
    const older = newest.get(slot);
    if (older) { storageRemove(`${entryKey(older)}:attempt`); storageRemove(entryKey(older)); }
    newest.set(slot, entry);
  }
  for (const entry of newest.values()) {
    const snapshot = collectionSnapshots.get(JSON.stringify([entry.ownerId, entry.documentId, entry.collection]))!;
    const adopted: DocumentWrite = { ...entry, generation: snapshot.generation };
    const scope = scopeKey(adopted);
    if (!observedRevisions.has(scope)) {
      const revision = Number(snapshot.revisions[entry.pageKey] ?? 0);
      if (!Number.isSafeInteger(revision) || revision < 0) continue;
      observedRevisions.set(scope, revision);
    }
    persist(entryKey(adopted), adopted);
  }
}

export function retryDocumentWrites(ownerId: string, execute: (entry: DocumentWrite) => Promise<number>, currentOwner: () => Promise<string | null>): Promise<void> {
  const running = active.get(ownerId);
  if (running) return running;
  const run = (async () => {
    adoptRegisteredGeneration(ownerId);
    const seen = new Set<string>();
    const candidates = listDocumentWrites(ownerId).sort((a, b) =>
      (storageGet<number>(`${entryKey(a)}:attempt`) ?? 0) - (storageGet<number>(`${entryKey(b)}:attempt`) ?? 0));
    let attempts = 0;
    for (const candidate of candidates) {
      let entry = candidate;
      const scope = scopeKey(entry);
      if (seen.has(scope)) continue;
      seen.add(scope);
      // A write blocked only for lack of a baseline is resolved once this tab has
      // read the scope's revision from the server. It may go on its own only when
      // the server scope is empty (revision 0): there is nothing to overwrite.
      // If the server already holds rows (possibly newer work from another
      // device), sending it would replace them silently, so it becomes a
      // conflict and the recovery panel lets the user keep or discard it.
      if (entry.status === 'blocked' && entry.expectedRevision === null && observedRevisions.has(scope)
        && !storageGet(cancelledKey(ownerId, entry.documentId))) {
        const observed = observedRevisions.get(scope) ?? 0;
        if (observed === 0) {
          entry = { ...entry, status: 'pending', expectedRevision: 0 };
          delete entry.error;
        } else {
          entry = { ...entry, status: 'conflict',
            error: 'This document has newer changes saved from another device. Save a copy of this version or discard it.' };
        }
        persist(entryKey(entry), entry);
      }
      if (entry.status !== 'pending') continue;
      if (nextDocumentWrite(entry)?.writeId !== entry.writeId) continue;
      inFlight.add(entry.writeId);
      try {
        if (await currentOwner() !== ownerId) return;
        try {
          persist(`${entryKey(entry)}:attempt`, Date.now());
          attempts++;
          const revision = await execute(entry);
          if (await currentOwner() !== ownerId) return;
          acknowledgeDocumentWrite(entry, revision);
        } catch (error) {
          if (await currentOwner() !== ownerId) return;
          const code = (error as { code?: string }).code;
          failDocumentWrite(entry, error, code === 'DOCUMENT_CONFLICT' || code === 'DOCUMENT_DELETED' || code === 'DOCUMENT_GENERATION_MISMATCH');
        }
      } finally { inFlight.delete(entry.writeId); }
      if (attempts >= 20) break;
    }
  })().finally(() => { active.delete(ownerId); });
  active.set(ownerId, run);
  return run;
}
