import { AI_TEXT_LIMITS, AI_CHAT_MESSAGE_LIMIT } from '@/lib/aiInputLimits';
import { createClient } from '@/lib/supabase/client';
import { AI_UPGRADE_REQUIRED, AIUpgradeRequiredError } from '@/lib/aiAccess';
import { AI_EMPTY_ANSWER, AI_EMPTY_ANSWER_ERROR } from '@/lib/aiResponse';

/**
 * Calls /api/ai for the four narrowly-typed actions. The /api/ai route
 * returns `{ result: string }` on success and `{ error: string }` on
 * application-level failures. But network-layer failures (proxy CORS
 * 403, Vercel edge timeout HTML, CSP block pages) can return non-JSON
 * bodies — so we read the body as text first, then try-parse for the
 * happy path and fall back to the raw text in the error path. This
 * keeps the thrown error message meaningful instead of an opaque
 * `Unexpected token 'F'` parse error.
 */

export async function callAI(action: 'summary', text: string): Promise<string>;
export async function callAI(action: 'translate', text: string, language: string): Promise<string>;
export async function callAI(action: 'explain', text: string): Promise<string>;
export async function callAI(action: 'flashcards', text: string): Promise<string>;
export async function callAI(action: Exclude<keyof typeof AI_TEXT_LIMITS, 'chat'>, text: string, language?: string): Promise<string> {
  return postAI({ action, text: text.slice(0, AI_TEXT_LIMITS[action]), language });
}

export async function callAIChat(pageText: string, message: string): Promise<string> {
  return postAI({
    action: 'chat',
    text: pageText.slice(0, AI_TEXT_LIMITS.chat),
    message: message.slice(0, AI_CHAT_MESSAGE_LIMIT),
  });
}

// ── Shared transport ──────────────────────────────────────────────────────────

async function postAI(body: Record<string, unknown>): Promise<string> {
  const { data: { session } } = await createClient().auth.getSession();
  const token = session?.access_token;

  const res = await fetch('/api/ai', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  // Read as text so we can fall back gracefully when the response is a
  // non-JSON error page (proxy CORS 'Forbidden', Vercel edge timeout
  // HTML, etc.) instead of throwing 'Unexpected token …' on JSON.parse.
  const raw = await res.text();

  if (!res.ok) {
    // Prefer the JSON {error} shape that /api/ai itself returns; fall
    // back to the raw text body for non-JSON gateway errors.
    let detail = raw.slice(0, 200).trim();
    let code: string | undefined;
    try {
      const parsed = JSON.parse(raw) as { error?: string; message?: string; code?: string };
      detail = parsed.error ?? parsed.message ?? detail;
      code = parsed.code;
    } catch { /* keep the raw text */ }
    if (code === AI_UPGRADE_REQUIRED) throw new AIUpgradeRequiredError(detail);
    // Written for users: shown as is (see aiErrorMessage).
    if (code === AI_EMPTY_ANSWER) throw Object.assign(new Error(detail), { status: res.status, detail, userFacing: true });
    const status = res.statusText ? `${res.status} ${res.statusText}` : `${res.status}`;
    throw Object.assign(new Error(detail ? `${status}: ${detail}` : `AI request failed (${status})`), { status: res.status, detail });
  }

  // Success path — body is guaranteed JSON from /api/ai.
  const parsed = JSON.parse(raw) as { result?: string };
  window.dispatchEvent(new Event('studysync:ai-usage'));
  const result = typeof parsed.result === 'string' ? parsed.result : '';
  // Never show an empty bubble: an empty reply is reported as an error.
  if (!result.trim()) throw Object.assign(new Error(AI_EMPTY_ANSWER_ERROR), { detail: AI_EMPTY_ANSWER_ERROR, userFacing: true });
  return result;
}

/**
 * What to show the user for a failed AI request. Limit messages from the server
 * (429) are written for users; anything else (server errors, timeouts, network)
 * becomes the caller's generic message instead of raw HTTP text.
 */
export function aiErrorMessage(error: unknown, generic: string): string {
  const { status, detail, userFacing } = (error ?? {}) as { status?: number; detail?: string; userFacing?: boolean };
  // Limit messages (429) and errors the app marks as written for users.
  if ((status === 429 || userFacing === true) && typeof detail === 'string' && detail.trim()) return detail.trim();
  return generic;
}
