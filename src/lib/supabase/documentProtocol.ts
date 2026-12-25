import { preserveDocumentBeforeRemoval } from '@/lib/documentRecovery';
import { createClient } from './client';
import { DOCUMENT_NOT_REGISTERED_MESSAGE } from '@/lib/documentLimit';

/** Identity is persisted independently of caches so retries never acquire a new lifetime. */
const PREFIX = 'studysync_document_generation_';
export class DocumentConflictError extends Error {
  readonly code = 'DOCUMENT_CONFLICT';
  constructor(message: string) { super(message); this.name = 'DocumentConflictError'; }
}
function key(ownerId: string, documentId: string) {
  return PREFIX + encodeURIComponent(ownerId) + '_' + encodeURIComponent(documentId);
}
export function knownDocumentGeneration(ownerId: string, documentId: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  return localStorage.getItem(key(ownerId, documentId));
}
function remember(ownerId: string, documentId: string, generation: string) {
  const previous = knownDocumentGeneration(ownerId, documentId);
  if (previous && previous !== generation) throw new DocumentConflictError('Document generation changed. Keep your edits as a recovery copy.');
  // A durable identity is mandatory before a write; unavailable storage fails closed.
  localStorage.setItem(key(ownerId, documentId), generation);
}
export async function assertDocumentOwner(ownerId: string): Promise<void> {
  const { data: { user }, error } = await createClient().auth.getUser();
  if (error || user?.id !== ownerId) throw new Error('The account changed before document synchronization finished.');
}
async function remoteDocument(ownerId: string, documentId: string) {
  await assertDocumentOwner(ownerId);
  const client = createClient();
  const { data, error } = await client.from('documents').select('id,user_id,generation').eq('id', documentId).eq('user_id', ownerId).maybeSingle();
  if (error) throw error;
  await assertDocumentOwner(ownerId);
  if (data) {
    if (!data.generation || data.user_id !== ownerId) throw new DocumentConflictError('Document protocol is unavailable. Keep the local copy until the application and migration are aligned.');
    remember(ownerId, documentId, data.generation);
    return data.generation as string;
  }
  const { data: tombstone, error: tombstoneError } = await client.from('document_tombstones').select('document_id').eq('document_id', documentId).eq('user_id', ownerId).maybeSingle();
  if (tombstoneError) throw tombstoneError;
  await assertDocumentOwner(ownerId);
  if (tombstone) {
    // Older clients may have pending edits only in their cache/legacy markers.
    // Make those exportable before marking this identity recovery-only.
    preserveDocumentBeforeRemoval(ownerId, documentId, documentId);
    throw new DocumentConflictError('This document was deleted. Your unsynced edits require an explicit recovery copy.');
  }
  return null;
}

/** An annotation write may validate a parent, but never create one implicitly. */
export async function requireDocumentGeneration(ownerId: string, documentId: string): Promise<string> {
  const generation = await remoteDocument(ownerId, documentId);
  if (!generation) throw new DocumentConflictError(DOCUMENT_NOT_REGISTERED_MESSAGE);
  return generation;
}

/** Only explicit document opening/recovery registers a new identity. Tombstones win in SQL. */
export async function registerDocument(ownerId: string, doc: { id: string; name: string; type: string; pageCount?: number }): Promise<string> {
  const existing = await remoteDocument(ownerId, doc.id);
  if (existing) {
    // Older uploads were registered without a page count; fill it in once.
    if (doc.pageCount) {
      await createClient().from('documents').update({ page_count: doc.pageCount })
        .match({ id: doc.id, user_id: ownerId }).is('page_count', null)
        .then(({ error }) => { if (error) console.warn('[documents] page count backfill skipped:', error.message); });
    }
    return existing;
  }
  const generation = knownDocumentGeneration(ownerId, doc.id) ?? crypto.randomUUID();
  remember(ownerId, doc.id, generation);
  await assertDocumentOwner(ownerId);
  // Two different files may share a name. Databases that still carry the old
  // unique rule on (user_id, name) refuse the second one; there it is saved as
  // "name (2)", "name (3)"… A migration removes the rule.
  for (let copy = 1; ; copy++) {
    const { error } = await createClient().from('documents').insert({
      id: doc.id, user_id: ownerId, generation, name: copy === 1 ? doc.name : `${doc.name} (${copy})`, type: doc.type,
      page_count: doc.pageCount ?? null, updated_at: new Date().toISOString(),
    });
    if (!error) break;
    // A concurrent registration/lost response is accepted only after identity readback.
    if (error.code === '23505') {
      const confirmed = await remoteDocument(ownerId, doc.id);
      if (confirmed === generation) return generation;
      if (confirmed === null && copy < 20 && `${error.message} ${error.details ?? ''}`.includes('documents_user_id_name_key')) continue;
    }
    throw error;
  }
  await assertDocumentOwner(ownerId);
  return generation;
}
