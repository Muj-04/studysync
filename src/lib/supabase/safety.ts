import { sb, userId } from './dbShared';

// ── Blocking and reporting ────────────────────────────────────────────────────
// The rules live in the database (migration 20261224020000): a block hides
// posts and comments in both directions and refuses friend requests, direct
// messages and room invitations between the two users; a report is stored with
// a copy of the reported text, taken by the database, for the owner to review.

export const REPORT_REASONS = ['spam', 'harassment', 'hate', 'sexual', 'self_harm', 'illegal', 'other'] as const;
export type ReportReason = typeof REPORT_REASONS[number];
export type ReportTargetType = 'post' | 'comment' | 'message' | 'user';
export const REPORT_DETAILS_MAX = 1000;

/** sent · already (reported before) · limit (too many today) · gone (deleted meanwhile) · failed (try again) */
export type ReportResult = 'sent' | 'already' | 'limit' | 'gone' | 'failed';

export async function reportContent(report: {
  targetType: ReportTargetType;
  targetId: string;
  reason: ReportReason;
  details?: string;
}): Promise<ReportResult> {
  const uid = await userId(); if (!uid) return 'failed';
  if (!REPORT_REASONS.includes(report.reason)) return 'failed';
  const { sanitizeText } = await import('@/lib/sanitize');
  const details = sanitizeText(report.details ?? '').slice(0, REPORT_DETAILS_MAX);
  const { error } = await sb()
    .from('content_reports')
    .insert({ reporter_id: uid, target_type: report.targetType, target_id: report.targetId, reason: report.reason, details });
  if (!error) return 'sent';
  if (error.code === '23505') return 'already';
  if (error.code === 'RPT02') return 'limit';
  if (error.code === 'RPT01') return 'gone';
  console.error('[DB] reportContent error:', error.message);
  return 'failed';
}

/** True once the block exists (also when it already existed). */
export async function blockUser(otherUserId: string): Promise<boolean> {
  const uid = await userId(); if (!uid || uid === otherUserId) return false;
  const { error } = await sb().from('user_blocks').insert({ blocker_id: uid, blocked_id: otherUserId });
  if (error && error.code !== '23505') { console.error('[DB] blockUser error:', error.message); return false; }
  return true;
}

export async function unblockUser(otherUserId: string): Promise<boolean> {
  const uid = await userId(); if (!uid) return false;
  const { error } = await sb().from('user_blocks').delete().eq('blocker_id', uid).eq('blocked_id', otherUserId);
  if (error) { console.error('[DB] unblockUser error:', error.message); return false; }
  return true;
}

export interface BlockedUser {
  userId: string;
  username: string | null;
  avatarUrl: string | null;
  blockedAt: string;
}

/** The users this account blocked, newest first. null when the list could not be read. */
export async function getBlockedUsers(): Promise<BlockedUser[] | null> {
  const uid = await userId(); if (!uid) return null;
  const { data, error } = await sb()
    .from('user_blocks')
    .select('blocked_id, created_at')
    .eq('blocker_id', uid)
    .order('created_at', { ascending: false });
  if (error) { console.error('[DB] getBlockedUsers error:', error.message); return null; }
  const rows = (data ?? []) as Array<{ blocked_id: string; created_at: string }>;
  if (rows.length === 0) return [];
  const { data: profiles, error: profileError } = await sb()
    .from('profiles')
    .select('id, username, handle, avatar_url')
    .in('id', rows.map((row) => row.blocked_id));
  if (profileError) console.error('[DB] getBlockedUsers profiles error:', profileError.message);
  const byId = new Map(((profiles ?? []) as Array<{ id: string; username: string | null; handle: string | null; avatar_url: string | null }>).map((p) => [p.id, p]));
  return rows.map((row) => ({
    userId: row.blocked_id,
    username: byId.get(row.blocked_id)?.username ?? byId.get(row.blocked_id)?.handle ?? null,
    avatarUrl: byId.get(row.blocked_id)?.avatar_url ?? null,
    blockedAt: row.created_at,
  }));
}
