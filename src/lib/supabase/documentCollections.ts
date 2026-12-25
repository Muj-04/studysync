import { createClient } from './client';
import { assertDocumentOwner, knownDocumentGeneration, requireDocumentGeneration, DocumentConflictError } from './documentProtocol';
import { isDocumentRecoveryOnly, acknowledgeDocumentWrite, failDocumentWrite, markDocumentWriteInFlight, releaseDocumentWriteInFlight, nextDocumentWrite, observeDocumentCollection, observeDocumentCollectionSnapshot, stageDocumentWrite, retryDocumentWrites, listDocumentWrites, UNKNOWN_GENERATION, type DocumentScope, type DocumentWrite } from '@/lib/documentOutbox';
import { enqueueDocumentWrite } from '@/lib/persistence/documentQueue';

export type DocumentCollection = 'text_notes' | 'bookmarks' | 'key_terms' | 'blank_pages' | 'flashcards' | 'drawings' | 'page_image_annotations' | 'session_state';
export interface DocumentReadBatch { accept(collection: DocumentCollection, rows: Record<string, unknown>[], observe: () => void, revisions?: Record<string, unknown>): void }
const initializedScopes = new Set<string>();
const snapshots = new Map<string, Record<string, number>>();
const snapshotKey = (owner: string, doc: string, generation: string, collection: string) => JSON.stringify([owner, doc, generation, collection]);
export async function documentOwner(expectedOwner?: string): Promise<string> {
  const { data: { user }, error } = await createClient().auth.getUser();
  if (error || !user) throw new Error('Sign in to sync study data');
  if (expectedOwner && user.id !== expectedOwner) throw new Error('The account changed before document synchronization finished.');
  return user.id;
}
/** Rows and revisions come from one server snapshot, never separate race-prone reads. */
export async function readDocumentCollection(collection: DocumentCollection, documentId: string, batch?: DocumentReadBatch): Promise<Record<string, unknown>[]> {
  const ownerId = await documentOwner();
  const generation = await requireDocumentGeneration(ownerId, documentId);
  const { data, error } = await createClient().rpc('read_document_collection_v2', { p_collection: collection, p_document_id: documentId, p_generation: generation });
  if (error) throw protocolError(error);
  await assertDocumentOwner(ownerId);
  if (!data || !Array.isArray(data.rows) || !data.revisions) throw new Error('The document snapshot is incomplete. Local edits were retained.');
  const observe = () => {
    observeDocumentCollectionSnapshot({ ownerId, documentId, generation, collection, pageKey: '' }, data.revisions);
    snapshots.set(snapshotKey(ownerId, documentId, generation, collection), data.revisions);
    for (const [pageKey, revision] of Object.entries(data.revisions)) {
      observeDocumentCollection({ ownerId, documentId, generation, collection, pageKey }, Number(revision));
      initializedScopes.add(JSON.stringify([ownerId, documentId, generation, collection, pageKey]));
    }
  };
  if (batch) batch.accept(collection, data.rows, observe, data.revisions); else observe();
  return data.rows;
}
function protocolError(error: { message?: string; code?: string }) {
  if (/^PD[DC]/.test(error.code ?? '') || /DOCUMENT_(DELETED|CONFLICT|GENERATION_MISMATCH)|revision conflict|generation|deleted/i.test(error.message ?? '')) {
    return new DocumentConflictError(error.message ?? 'The cloud document changed. Keep your recovery copy.');
  }
  return Object.assign(new Error(error.message ?? 'Document synchronization failed'), { code: error.code });
}
export async function executeDocumentWrite(entry: DocumentWrite): Promise<number> {
  await assertDocumentOwner(entry.ownerId);
  if (isDocumentRecoveryOnly(entry.ownerId, entry.documentId)) throw new DocumentConflictError('Original document is retained for recovery only. Create a new copy.');
  if (entry.expectedRevision === null) throw new DocumentConflictError('No observed cloud revision. Keep these edits as a recovery copy.');
  const { data, error } = await createClient().rpc('replace_study_collection_v2', {
    p_collection: entry.collection, p_document_id: entry.documentId, p_generation: entry.generation,
    p_page_key: entry.pageKey || null, p_expected_revision: entry.expectedRevision, p_write_id: entry.writeId, p_rows: entry.rows,
  });
  if (error) throw protocolError(error);
  await assertDocumentOwner(entry.ownerId);
  if ((typeof data !== 'number' && (typeof data !== 'string' || !/^\d+$/.test(data))) || data === null) {
    throw new Error('Missing document write acknowledgement; retry will use the same operation ID.');
  }
  const revision = Number(data);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Missing document write acknowledgement; retry will use the same operation ID.');
  return revision;
}
/**
 * Owner for staging a write. Staging only touches this browser's outbox, so it
 * must not need the network: a save made while offline has to be queued (and
 * retried later), not dropped into a recovery copy. The session stored in this
 * browser is enough here; the server identity is checked again by
 * assertDocumentOwner() right before the write is sent.
 */
export async function localDocumentOwner(expectedOwner?: string): Promise<string> {
  let sessionUser: string | null = null;
  try {
    const { data: { session } } = await createClient().auth.getSession();
    sessionUser = session?.user?.id ?? null;
  } catch { sessionUser = null; }
  if (sessionUser) {
    if (expectedOwner && sessionUser !== expectedOwner) throw new Error('The account changed before document synchronization finished.');
    return sessionUser;
  }
  // No readable session (for example an expired token that cannot refresh while
  // offline). The caller's owner is the account that made the edit.
  if (expectedOwner) return expectedOwner;
  return documentOwner();
}
/**
 * Drawing saves wait for a short pause in drawing before they are sent. Each
 * stroke is already kept on this device (outbox) the moment it ends, so the
 * wait loses nothing; it turns a burst of strokes into one upload instead of
 * one per stroke. Never longer than DRAWING_MAX_WAIT_MS from the first unsent
 * stroke, and right away when the page is hidden or closed.
 */
const DRAWING_PAUSE_MS = 1500;
const DRAWING_MAX_WAIT_MS = 5000;
const drawingBursts = new Map<string, { first: number; last: number }>();
let flushDrawings = false;
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const flush = () => { flushDrawings = true; window.setTimeout(() => { flushDrawings = false; }, 1000); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
}
async function waitForDrawingPause(scopeKey: string): Promise<void> {
  const now = Date.now();
  const burst = drawingBursts.get(scopeKey);
  drawingBursts.set(scopeKey, { first: burst?.first ?? now, last: now });
  for (;;) {
    const current = drawingBursts.get(scopeKey);
    if (!current || flushDrawings) return; // already sent by a newer save, or page closing
    const t = Date.now();
    const left = Math.min(current.last + DRAWING_PAUSE_MS, current.first + DRAWING_MAX_WAIT_MS) - t;
    if (left <= 0) return;
    await new Promise(resolve => setTimeout(resolve, Math.min(left, 250)));
  }
}
/** Durable capture happens before queueing; retries preserve identity, payload and baseline. */
export async function writeDocumentCollection(collection: DocumentCollection, documentId: string, rows: unknown[], pageKey: string | null = null, expectedOwner?: string): Promise<void> {
  const ownerId = await localDocumentOwner(expectedOwner);
  const generation = knownDocumentGeneration(ownerId, documentId) ?? UNKNOWN_GENERATION;
  const scope: DocumentScope = { ownerId, documentId, generation, collection, pageKey: pageKey ?? '' };
  const observed = snapshots.get(snapshotKey(ownerId, documentId, generation, collection));
  const scopeKey = JSON.stringify([ownerId, documentId, generation, collection, scope.pageKey]);
  if (observed && !initializedScopes.has(scopeKey)) {
    observeDocumentCollection(scope, observed[scope.pageKey] ?? 0);
    initializedScopes.add(scopeKey);
  }
  const staged = stageDocumentWrite(scope, rows);
  // Clearing (no rows) goes out right away: "delete all drawings" clears page by page.
  if (collection === 'drawings' && rows.length > 0) await waitForDrawingPause(scopeKey);
  await enqueueDocumentWrite(documentId, async () => {
    await assertDocumentOwner(ownerId);
    for (;;) {
      const entry = nextDocumentWrite(scope);
      if (!entry) return;
      if (entry.status !== 'pending') throw new DocumentConflictError(entry.error ?? 'Document edits need explicit recovery.');
      markDocumentWriteInFlight(entry.writeId);
      drawingBursts.delete(scopeKey);
      try {
        const revision = await executeDocumentWrite(entry);
        acknowledgeDocumentWrite(entry, revision);
        // Advance this tab's snapshot only for acknowledged local writes.
        if (observed) observed[scope.pageKey] = revision;
      } catch (error) {
        failDocumentWrite(entry, error, error instanceof DocumentConflictError);
        throw error;
      } finally {
        releaseDocumentWriteInFlight(entry.writeId);
      }
      if (entry.writeId === staged.writeId) return;
    }
  });
}
/** Fired after a retry pass so open documents re-read the cloud and drop safety copies it now holds. */
export const DOCUMENT_WRITES_RETRIED_EVENT = 'studysync:document-writes-retried';
function outboxState(ownerId: string): string {
  try { return listDocumentWrites(ownerId).map(entry => `${entry.writeId}:${entry.status}:${entry.generation}:${entry.expectedRevision}`).join('|'); }
  catch { return 'unreadable'; }
}
export function retryPendingDocumentWrites(ownerId: string): Promise<void> {
  const before = outboxState(ownerId);
  return retryDocumentWrites(ownerId, executeDocumentWrite, async () => {
    const { data: { user } } = await createClient().auth.getUser();
    return user?.id ?? null;
  }).finally(() => {
    // Only when the pass changed something (sent, acknowledged, failed or
    // unblocked a write): otherwise there is nothing new to read, and opening
    // the workspace or switching back to the tab would re-read the document.
    if (outboxState(ownerId) === before) return;
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(DOCUMENT_WRITES_RETRIED_EVENT, { detail: { ownerId } }));
  });
}
