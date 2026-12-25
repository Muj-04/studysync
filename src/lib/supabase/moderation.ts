import { sb, userId } from './dbShared';
import type { ModerationAction, ModerationReport } from '@/lib/moderation';

// ── Moderation (the Reports screen in Settings) ────────────────────────────
// Who is a moderator is decided by the database (public.moderators). These
// helpers only ask; the server route checks again on every request.

/** True when the signed-in user may open the Reports screen. */
export async function isModerator(): Promise<boolean> {
  const uid = await userId(); if (!uid) return false;
  const { data, error } = await sb().from('moderators').select('user_id').eq('user_id', uid).maybeSingle();
  // A failed lookup hides the link; it never shows it.
  return !error && Boolean(data);
}

async function accessToken(): Promise<string | null> {
  const { data: { session } } = await sb().auth.getSession();
  return session?.access_token ?? null;
}

/** forbidden: not a moderator (or signed out) · failed: try again */
export type ReportList = { reports: ModerationReport[]; openCount: number } | 'forbidden' | 'failed';

export async function fetchReports(status: 'open' | 'closed'): Promise<ReportList> {
  try {
    const token = await accessToken();
    if (!token) return 'forbidden';
    const response = await fetch(`/api/moderation/reports?status=${status}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    if (response.status === 401 || response.status === 403) return 'forbidden';
    if (!response.ok) return 'failed';
    const body = await response.json() as { reports?: ModerationReport[]; openCount?: number };
    if (!Array.isArray(body.reports)) return 'failed';
    return { reports: body.reports, openCount: typeof body.openCount === 'number' ? body.openCount : 0 };
  } catch (e) {
    console.error('[Moderation] report list failed:', e);
    return 'failed';
  }
}

/** done · closed (someone closed it meanwhile) · forbidden · failed (nothing was changed for certain: reload) */
export type ResolveResult = 'done' | 'closed' | 'forbidden' | 'failed';

export async function resolveReport(reportId: string, action: ModerationAction, note = ''): Promise<ResolveResult> {
  try {
    const token = await accessToken();
    if (!token) return 'forbidden';
    const response = await fetch('/api/moderation/reports', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reportId, action, note }),
    });
    if (response.ok) return 'done';
    if (response.status === 409 || response.status === 404) return 'closed';
    if (response.status === 401 || response.status === 403) return 'forbidden';
    return 'failed';
  } catch (e) {
    console.error('[Moderation] closing a report failed:', e);
    return 'failed';
  }
}
