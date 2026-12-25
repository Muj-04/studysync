import type { VoiceNote } from '@/types';
import { getSignedInUser } from '@/lib/supabase/signedInUser';
interface AudioCopy { ownerId: string; documentId: string; id: string; blob: Blob; title?: string; pageNumber: number | string }
async function database(owner: string): Promise<IDBDatabase> {
  // The session stored on this device counts when the auth server cannot be
  // reached. A plain getUser() failed offline, so a recording made offline,
  // the one that needs this copy most, got none.
  const { data: { user } } = await getSignedInUser();
  if (user?.id !== owner) throw new Error('Account changed before audio recovery');
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(`studysync_recovery_audio_${encodeURIComponent(owner)}`, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('audio', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
export async function retainRecoveryAudio(owner: string, note: VoiceNote): Promise<void> {
  if (!note.audioBlob?.size) return;
  const db = await database(owner);
  try { await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('audio', 'readwrite');
    transaction.objectStore('audio').put({ ownerId: owner, documentId: note.documentId, id: note.id, blob: note.audioBlob, title: note.title, pageNumber: note.pageNumber } satisfies AudioCopy);
    transaction.oncomplete = () => resolve(); transaction.onerror = () => reject(transaction.error);
  }); } finally { db.close(); }
}
export async function readRecoveryAudio(owner: string, documentId: string): Promise<AudioCopy[]> {
  const db = await database(owner);
  try { return await new Promise<AudioCopy[]>((resolve, reject) => {
    const request = db.transaction('audio', 'readonly').objectStore('audio').getAll();
    request.onsuccess = () => resolve((request.result as AudioCopy[]).filter(entry => entry.ownerId === owner && entry.documentId === documentId));
    request.onerror = () => reject(request.error);
  }); } finally { db.close(); }
}
/** Ids of the recordings this account made on this device and still holds a copy of. */
export async function recoveryAudioIds(owner: string): Promise<Set<string>> {
  const db = await database(owner);
  try { return await new Promise<Set<string>>((resolve, reject) => {
    const request = db.transaction('audio', 'readonly').objectStore('audio').getAllKeys();
    request.onsuccess = () => resolve(new Set(request.result.map(String)));
    request.onerror = () => reject(request.error);
  }); } finally { db.close(); }
}
export async function discardRecoveryAudio(owner: string, documentId: string): Promise<void> {
  const db = await database(owner);
  try { await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('audio', 'readwrite');
    const store = transaction.objectStore('audio');
    const request = store.getAll();
    request.onsuccess = () => {
      for (const entry of request.result as AudioCopy[]) if (entry.ownerId === owner && entry.documentId === documentId) store.delete(entry.id);
    };
    transaction.oncomplete = () => resolve(); transaction.onerror = () => reject(transaction.error);
  }); } finally { db.close(); }
}
