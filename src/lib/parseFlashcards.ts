export interface ParsedFlashcard { question: string; answer: string }

/**
 * The AI returns flashcards as a JSON array, often wrapped in a ```json fence
 * or surrounded by a sentence. Extract the array and keep only well-formed
 * question/answer pairs. Returns null when nothing usable is found, so the
 * caller can fall back to showing the raw reply.
 */
export function parseFlashcards(reply: string): ParsedFlashcard[] | null {
  const text = reply.replace(/```(?:json)?/gi, '');
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  let data: unknown;
  try { data = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  if (!Array.isArray(data)) return null;
  const cards = data.flatMap((item): ParsedFlashcard[] => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    const question = record.question ?? record.front ?? record.q;
    const answer = record.answer ?? record.back ?? record.a;
    if (typeof question !== 'string' || typeof answer !== 'string') return [];
    const q = question.trim(), a = answer.trim();
    return q && a ? [{ question: q, answer: a }] : [];
  });
  return cards.length ? cards : null;
}
