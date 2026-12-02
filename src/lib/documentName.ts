const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Old uploads (June–July 2026) saved the document id as its name. Show a
 *  readable fallback instead of a raw id; real names are returned unchanged. */
export function displayDocumentName(id: string, name: string | null | undefined): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed || trimmed === id || UUID.test(trimmed)) return 'Untitled document';
  return trimmed;
}
