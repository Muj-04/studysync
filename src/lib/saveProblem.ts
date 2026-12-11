import type { DocumentWrite } from '@/lib/documentOutbox';
import type { LocalDocumentRecovery } from '@/lib/documentRecovery';

/** A save still waiting after this long counts as a problem (stuck), even without an error. */
export const STUCK_AFTER_MS = 20_000;

/**
 * Saves waiting to upload are normal: every edit is kept on this device first
 * and sent a moment later. Only real problems count: a save that failed
 * (offline, server error), one stuck for a while, one that needs recovery
 * (conflict, no known cloud version), or a safety copy that is not being
 * uploaded.
 */
export function hasSaveProblem(items: { local?: LocalDocumentRecovery; pending: DocumentWrite[] }[], now: number): boolean {
  return items.some(item => (item.local !== undefined && item.pending.length === 0)
    || item.pending.some(entry => entry.status !== 'pending' || entry.error !== undefined || now - entry.createdAt >= STUCK_AFTER_MS));
}
