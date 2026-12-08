/**
 * Document limit (Free plan: 3 documents).
 *
 * The limit is about documents saved to the account, not the tabs open in
 * this Workspace. Counting open tabs let a fresh device (0 tabs) open more
 * documents than the plan allows; the database then refused to save them,
 * so their notes, drawings and recordings stayed on that device only.
 */

/**
 * Which of the picked files can be opened.
 *
 * - A file that is already one of the account's documents (re-opening it on
 *   another device, or opening it again) is always allowed.
 * - A new file is allowed while the account has room for it.
 *
 * `identify` returns the document id a file would get, or null when it can't
 * be worked out (it is then treated as new).
 */
export async function filesWithinDocumentLimit<F>(
  files: readonly F[],
  limit: number,
  accountDocumentIds: ReadonlySet<string>,
  identify: (file: F) => Promise<string | null>,
): Promise<{ allowed: F[]; blocked: number }> {
  if (limit === Infinity) return { allowed: [...files], blocked: 0 };
  const allowed: F[] = [];
  const counted = new Set(accountDocumentIds);
  let blocked = 0;
  for (const file of files) {
    const id = await identify(file).catch(() => null);
    if (id && counted.has(id)) { allowed.push(file); continue; }
    if (counted.size < limit) {
      allowed.push(file);
      counted.add(id ?? `new:${counted.size}:${allowed.length}`);
    } else {
      blocked += 1;
    }
  }
  return { allowed, blocked };
}

/** The database refused a new document because the plan's limit is reached. */
export function isDocumentQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 'PDQ01' || (typeof message === 'string' && message.includes('Document quota exceeded'));
}

export const DOCUMENT_NOT_REGISTERED_MESSAGE = 'The document is missing or has not been registered. Keep your local edits.';

/** A save failed because the document itself isn't saved to the account. */
export function isDocumentNotRegisteredError(error: unknown): boolean {
  return error instanceof Error && error.message === DOCUMENT_NOT_REGISTERED_MESSAGE;
}
