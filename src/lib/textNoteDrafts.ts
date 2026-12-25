import type { TextNote } from '@/types';

/**
 * Text notes on a page, and the one that is being typed.
 *
 * A note without text is never saved. A new note starts as a "draft" that only
 * the page on screen knows about; it joins the saved notes with its first
 * character and leaves them again if the text is deleted. Before this, a click
 * with the text tool saved an empty note at once: it had no border, could not
 * be seen, and still caught the pen.
 */

export interface TextNoteDraft {
  note: TextNote;
  /** Position among the saved notes, so typing does not reorder the page. */
  index: number;
}

export interface TextNoteChange {
  /** The notes to save, or undefined when the saved notes stay as they are. */
  notes?: TextNote[];
  draft: TextNoteDraft | null;
}

export function hasText(note: TextNote): boolean {
  return note.content.trim() !== '';
}

/** The notes worth showing and saving: empty ones left by older versions are dropped. */
export function savedNotes(notes: TextNote[]): TextNote[] {
  return notes.some((note) => !hasText(note)) ? notes.filter(hasText) : notes;
}

/** A new, empty note at a point given in percent of the page. */
export function newTextNote(id: string, xPercent: number, yPercent: number): TextNote {
  return {
    id,
    x: Math.max(0, Math.min(78, xPercent)),
    y: Math.max(0, Math.min(95, yPercent)),
    width: 20,
    height: 5, // kept for older data; the real height follows the text
    content: '',
    fontSize: 13,
    color: '#222222',
  };
}

/** What is drawn: the saved notes, with the draft at its place. */
export function notesOnScreen(notes: TextNote[], draft: TextNoteDraft | null): TextNote[] {
  const shown = savedNotes(notes);
  if (!draft || shown.some((note) => note.id === draft.note.id)) return shown;
  const next = [...shown];
  next.splice(Math.min(draft.index, next.length), 0, draft.note);
  return next;
}

/**
 * One note changed (typing, size, colour, category).
 * `editing` says whether that note's editor is open: only then may an emptied
 * note wait as a draft; otherwise an empty note is removed.
 */
export function changeTextNote(
  notes: TextNote[],
  draft: TextNoteDraft | null,
  updated: TextNote,
  editing: boolean,
): TextNoteChange {
  const saved = savedNotes(notes);
  const at = saved.findIndex((note) => note.id === updated.id);

  if (at < 0) {
    // Not saved yet: it is the draft, or nothing we know.
    if (!draft || draft.note.id !== updated.id) return { draft };
    if (!hasText(updated)) return { draft: { ...draft, note: updated } };
    const next = [...saved];
    next.splice(Math.min(draft.index, next.length), 0, updated);
    return { notes: next, draft: null };
  }

  if (!hasText(updated)) {
    const next = saved.filter((note) => note.id !== updated.id);
    return { notes: next, draft: editing ? { note: updated, index: at } : draft };
  }

  return { notes: saved.map((note) => (note.id === updated.id ? updated : note)), draft };
}
