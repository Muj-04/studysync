import { storageGet, storageSet } from '@/lib/storage';

// Documents whose tab the user closed. Closing a tab keeps the document, its
// notes and its file; it only stops the workspace from opening the tab again
// on the next visit. The document opens again from the Library, the dashboard
// or by adding the same file. (Cleared at sign-out with the other
// `studysync_` keys.)
const KEY = 'studysync_closed_tabs';
const LIMIT = 300;

export function closedTabIds(): Set<string> {
  const stored = storageGet<unknown>(KEY);
  return new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : []);
}

export function markTabClosed(documentId: string): void {
  const ids = [...closedTabIds()].filter((id) => id !== documentId);
  ids.push(documentId);
  storageSet(KEY, ids.slice(-LIMIT));
}

export function markTabOpen(documentId: string): void {
  const ids = closedTabIds();
  if (ids.delete(documentId)) storageSet(KEY, [...ids]);
}
