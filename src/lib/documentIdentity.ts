import { createClient } from '@/lib/supabase/client';
import { getAllStoredDocIds, getStoredPdf, savePdfBlob } from '@/lib/pdfStore';
import { isDocumentRecoveryOnly } from '@/lib/documentOutbox';

export async function fingerprintPdf(blob: Blob): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// How many times one file can be deleted and added again with an id that is
// still derived from its bytes. Past that the id is random (see identifyPdf).
const INCARNATIONS = 16;

/**
 * The ids one file can have in one account, in the order they are used. The
 * first is the id every device derives for the file. Deleting a document
 * retires its id for good (the server refuses it, so that late saves from
 * another device cannot bring the deleted document back), so the same file
 * added again takes the next one.
 */
async function derivedIds(userId: string, fingerprint: string): Promise<string[]> {
  return Promise.all(Array.from({ length: INCARNATIONS }, async (_, incarnation) => {
    const identity = await fingerprintPdf(new Blob([incarnation === 0 ? `${userId}:${fingerprint}` : `${userId}:${fingerprint}:${incarnation}`]));
    return `${identity.slice(0, 8)}-${identity.slice(8, 12)}-8${identity.slice(13, 16)}-a${identity.slice(17, 20)}-${identity.slice(20, 32)}`;
  }));
}

/** Which of these ids belong to documents this account deleted. Null when the account cannot be asked (offline). */
async function deletedIds(userId: string, ids: string[]): Promise<Set<string> | null> {
  try {
    const { data, error } = await createClient().from('document_tombstones').select('document_id').eq('user_id', userId).in('document_id', ids);
    if (error) return null;
    return new Set((data ?? []).map((row: { document_id: unknown }) => String(row.document_id)));
  } catch {
    return null;
  }
}

/** File bytes determine identity; a filename alone must never replace a document. */
export async function identifyPdf(file: File, explicitId?: string, expectedOwner?: string) {
  const fingerprint = await fingerprintPdf(file);
  const { data: { user }, error } = await createClient().auth.getUser();
  if (error || !user) throw new Error('Sign in to open a document');
  if (expectedOwner && user.id !== expectedOwner) throw new Error('Account changed before opening this document');
  const derived = await derivedIds(user.id, fingerprint);
  if (explicitId) {
    const existing = await getStoredPdf(explicitId, user.id);
    if (existing) {
      // Compare actual bytes before replacing any blob, even if cached metadata exists.
      if (await fingerprintPdf(existing.blob) !== fingerprint) {
        throw new Error('This PDF does not match the selected document. Open it as a new document instead.');
      }
    } else if (!derived.includes(explicitId)) {
      // Older random IDs have no verifiable content identity on another device.
      throw new Error('Cannot verify this older document on this device. Reopen it on the original device, or open this PDF as a new document.');
    }
    return { id: explicitId, fingerprint };
  }
  // Ids this file already has on this device (older documents have random ids), then the derived ones.
  const candidates: string[] = [];
  for (const id of await getAllStoredDocIds(user.id)) {
    const stored = await getStoredPdf(id, user.id);
    if (!stored) continue;
    const existingFingerprint = stored.fingerprint ?? await fingerprintPdf(stored.blob);
    if (!stored.fingerprint) await savePdfBlob(id, stored.blob, { filename: stored.filename, fingerprint: existingFingerprint }, user.id);
    if (existingFingerprint === fingerprint) candidates.push(id);
  }
  for (const id of derived) if (!candidates.includes(id)) candidates.push(id);
  // The same file added again after its document was deleted becomes a new
  // document. It used to get the deleted document's id, which the server
  // refuses: the file opened here but was never saved to the account.
  const deleted = await deletedIds(user.id, candidates);
  const id = candidates.find((candidate) => !deleted?.has(candidate) && !isDocumentRecoveryOnly(user.id, candidate));
  // Stable per account across devices, without uploading any PDF bytes. (A
  // random id, after many deletions of the same file, works on this device only.)
  return { id: id ?? crypto.randomUUID(), fingerprint };
}
