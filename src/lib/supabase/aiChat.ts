import { createClient } from '@/lib/supabase/client';
import type { ParsedFlashcard } from '@/lib/parseFlashcards';

/** Messages kept per document; the database trims to the same number. */
export const AI_CHAT_HISTORY_LIMIT = 10;

export interface StoredAiChatMessage {
  id: string;
  role: 'user' | 'ai';
  content: string;
  cards?: ParsedFlashcard[];
}

/** Keep only the latest messages, the same way the database does. */
export function latestAiChatMessages<T>(messages: readonly T[]): T[] {
  return messages.slice(-AI_CHAT_HISTORY_LIMIT);
}

/** The saved conversation for a document, oldest first. */
export async function fetchAiChat(documentId: string): Promise<StoredAiChatMessage[]> {
  const { data, error } = await createClient()
    .from('ai_chat_messages')
    .select('id, role, content, cards')
    .eq('document_id', documentId)
    .order('seq', { ascending: false })
    .limit(AI_CHAT_HISTORY_LIMIT);
  if (error) throw error;
  return (data ?? []).reverse().map((row: { id: string; role: 'user' | 'ai'; content: string; cards: ParsedFlashcard[] | null }) => ({
    id: row.id, role: row.role, content: row.content, ...(row.cards ? { cards: row.cards } : {}),
  }));
}

/** Save one message. The database keeps the latest 10 per document. */
export async function saveAiChatMessage(
  documentId: string,
  message: StoredAiChatMessage,
  pageNumber?: number | null,
): Promise<void> {
  const sb = createClient();
  const { data: { session } } = await sb.auth.getSession();
  const userId = session?.user.id;
  if (!userId) throw new Error('Sign in to save the AI chat');
  const { error } = await sb.from('ai_chat_messages').insert({
    id: message.id,
    user_id: userId,
    document_id: documentId,
    role: message.role,
    content: message.content.slice(0, 20000),
    cards: message.cards ?? null,
    page_number: pageNumber ?? null,
  });
  if (error) throw error;
}
