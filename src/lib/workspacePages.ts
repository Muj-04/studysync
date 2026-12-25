/**
 * Small rules about a document's pages in the workspace: PDF pages with the
 * user's blank pages between them ("virtual pages").
 */

export type PagePosition =
  | { type: 'pdf'; pdfPage: number }
  | { type: 'blank'; blankPage: { insertAfterPage: number } };

/**
 * A stored position that is still valid for a document of `pageCount` pages.
 * A position can point past the end: blank pages removed on another device,
 * or a position saved before they were removed.
 */
export function clampPageIndex(index: number, pageCount: number): number {
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(Math.trunc(index), pageCount - 1));
}

/**
 * The PDF page that belongs to a position. For a blank page it is the page
 * the blank page follows (page 1 for a blank page before the first page).
 * Split view keeps the PDF in the left pane while the position is on a blank
 * page; the left pane's drawing, images and notes are read and saved under
 * this page.
 */
export function pdfPageAt(position: PagePosition | null): number | null {
  if (!position) return null;
  return position.type === 'pdf' ? position.pdfPage : Math.max(1, position.blankPage.insertAfterPage);
}
