/**
 * The reply text from a Claude Messages API response.
 *
 * A response can hold several content blocks (for example a thinking block
 * before the answer), so reading only `content[0].text` can return an empty
 * string even though the model answered. Join every text block instead.
 */
export function answerText(message: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  return message.content
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('')
    .trim();
}

/** Short description of a response for logs when no text came back. */
export function describeEmptyAnswer(message: { stop_reason?: string | null; content: ReadonlyArray<{ type: string }> }): string {
  const blocks = message.content.map((block) => block.type).join(',') || 'none';
  return `stop_reason=${message.stop_reason ?? 'unknown'} blocks=${blocks}`;
}

export const AI_EMPTY_ANSWER = 'AI_EMPTY_ANSWER';
export const AI_EMPTY_ANSWER_ERROR = 'The AI didn\'t send an answer back. This request wasn\'t counted. Please try again.';
