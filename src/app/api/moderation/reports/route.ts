import { ApiRequestError, apiErrorResponse, bearerToken, isUuid, readJsonObject } from '@/lib/api/request';
import {
  MODERATION_NOTE_MAX, MODERATION_PAGE_SIZE, REMOVABLE_TARGET_TABLES,
  canRemoveTarget, isModerationAction, statusAfter,
  type ModerationPerson, type ModerationReport, type ReportStatus, type ReportTargetType,
} from '@/lib/moderation';
import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Reports made by users (public.content_reports), for moderators only.
 *
 * GET  ?status=open|closed  lists reports with the reported text.
 * POST { reportId, action, note? } closes a report (src/lib/moderation.ts).
 *
 * The caller must be signed in and have a row in public.moderators; that is
 * checked here on every request, and only then is the service role used.
 * Ordinary users can neither read other people's reports nor these columns
 * through the database (migrations 20261224020000 and 20261225000000).
 */

const NO_STORE = { 'Cache-Control': 'no-store' };

type ReportRow = {
  id: string;
  reporter_id: string;
  reported_user_id: string | null;
  target_type: ReportTargetType;
  target_id: string;
  reason: string;
  details: string;
  snapshot: string;
  status: ReportStatus;
  created_at: string;
  resolved_at: string | null;
  resolution_note: string;
};
const REPORT_COLUMNS = 'id, reporter_id, reported_user_id, target_type, target_id, reason, details, snapshot, status, created_at, resolved_at, resolution_note';

type Access =
  | { allowed: true; admin: SupabaseClient; userId: string }
  | { allowed: false; response: NextResponse };

function refuse(error: string, status: number): Access {
  return { allowed: false, response: NextResponse.json({ error }, { status, headers: NO_STORE }) };
}

/** The signed-in moderator, or the response that refuses the request. */
async function requireModerator(req: NextRequest): Promise<Access> {
  const token = bearerToken(req);
  if (!token) return refuse('unauthorized', 401);

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return refuse('moderation unavailable', 503);

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: { user }, error: userError } = await admin.auth.getUser(token);
  if (userError || !user) return refuse('unauthorized', 401);

  const { data: row, error } = await admin.from('moderators').select('user_id').eq('user_id', user.id).maybeSingle();
  if (error) throw new Error('moderator lookup failed');
  if (!row) return refuse('forbidden', 403);
  return { allowed: true, admin, userId: user.id };
}

export async function GET(req: NextRequest) {
  try { return await handleGet(req); } catch (error) { return apiErrorResponse(error); }
}

async function handleGet(req: NextRequest) {
  const moderator = await requireModerator(req);
  if (!moderator.allowed) return moderator.response;
  const { admin } = moderator;

  const closed = new URL(req.url).searchParams.get('status') === 'closed';
  const base = admin.from('content_reports').select(REPORT_COLUMNS);
  // Open: oldest first, so nothing waits behind newer reports. Closed: latest first.
  const query = closed
    ? base.neq('status', 'open').order('resolved_at', { ascending: false, nullsFirst: false })
    : base.eq('status', 'open').order('created_at', { ascending: true });
  const { data, error } = await query.limit(MODERATION_PAGE_SIZE);
  if (error) throw new Error('report list failed');
  const rows = (data ?? []) as ReportRow[];

  const { count: openCount, error: countError } = await admin
    .from('content_reports').select('id', { count: 'exact', head: true }).eq('status', 'open');
  if (countError) throw new Error('report count failed');

  // Names of the people involved.
  const personIds = [...new Set(rows.flatMap((row) => [row.reporter_id, row.reported_user_id]).filter((id): id is string => Boolean(id)))];
  const names = new Map<string, string>();
  if (personIds.length > 0) {
    const { data: profiles, error: profileError } = await admin.from('profiles').select('id, username, handle').in('id', personIds);
    if (profileError) throw new Error('report profile lookup failed');
    for (const profile of (profiles ?? []) as { id: string; username: string | null; handle: string | null }[]) {
      names.set(profile.id, profile.username || profile.handle || 'Unnamed user');
    }
  }
  const person = (id: string | null): ModerationPerson => (id ? { id, name: names.get(id) ?? 'Deleted user' } : null);

  // Which reported items still exist.
  const existing = new Set<string>();
  for (const type of ['post', 'comment', 'message'] as const) {
    const ids = [...new Set(rows.filter((row) => row.target_type === type).map((row) => row.target_id))];
    if (ids.length === 0) continue;
    const { data: found, error: targetError } = await admin.from(REMOVABLE_TARGET_TABLES[type]).select('id').in('id', ids);
    if (targetError) throw new Error('report target lookup failed');
    for (const item of (found ?? []) as { id: string }[]) existing.add(`${type}:${item.id}`);
  }

  // Open reports per reported user: one user with many reports stands out.
  const openAgainst = new Map<string, number>();
  const reportedIds = [...new Set(rows.map((row) => row.reported_user_id).filter((id): id is string => Boolean(id)))];
  if (reportedIds.length > 0) {
    const { data: openRows, error: openError } = await admin
      .from('content_reports').select('reported_user_id').eq('status', 'open').in('reported_user_id', reportedIds);
    if (openError) throw new Error('report tally failed');
    for (const row of (openRows ?? []) as { reported_user_id: string }[]) {
      openAgainst.set(row.reported_user_id, (openAgainst.get(row.reported_user_id) ?? 0) + 1);
    }
  }

  const reports: ModerationReport[] = rows.map((row) => ({
    id: row.id,
    targetType: row.target_type,
    targetExists: row.target_type === 'user' ? names.has(row.target_id) : existing.has(`${row.target_type}:${row.target_id}`),
    reason: row.reason,
    details: row.details,
    snapshot: row.snapshot,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolutionNote: row.resolution_note,
    reporter: person(row.reporter_id),
    reportedUser: person(row.reported_user_id),
    openAgainstUser: row.reported_user_id ? openAgainst.get(row.reported_user_id) ?? 0 : 0,
  }));
  return NextResponse.json({ reports, openCount: openCount ?? 0 }, { headers: NO_STORE });
}

export async function POST(req: NextRequest) {
  try { return await handlePost(req); } catch (error) { return apiErrorResponse(error); }
}

async function handlePost(req: NextRequest) {
  // Refuse before reading anything: a body from a stranger is never parsed.
  const moderator = await requireModerator(req);
  if (!moderator.allowed) return moderator.response;
  const { admin, userId } = moderator;

  const body = await readJsonObject(req);
  const { reportId, action } = body;
  if (!isUuid(reportId)) throw new ApiRequestError('Invalid reportId');
  if (!isModerationAction(action)) throw new ApiRequestError('Invalid action');
  if (body.note !== undefined && typeof body.note !== 'string') throw new ApiRequestError('Invalid note');
  const note = (typeof body.note === 'string' ? body.note : '').trim();
  if (note.length > MODERATION_NOTE_MAX) throw new ApiRequestError('Note is too long');

  const { data: found, error: readError } = await admin
    .from('content_reports').select('id, target_type, target_id, status').eq('id', reportId).maybeSingle();
  if (readError) throw new Error('report read failed');
  const report = found as { id: string; target_type: string; target_id: string; status: ReportStatus } | null;
  if (!report) return NextResponse.json({ error: 'report not found' }, { status: 404, headers: NO_STORE });
  if (report.status !== 'open') return NextResponse.json({ error: 'report already closed' }, { status: 409, headers: NO_STORE });

  const closing = { status: statusAfter(action), resolved_at: new Date().toISOString(), resolved_by: userId, resolution_note: note };

  if (action === 'remove') {
    if (!canRemoveTarget(report.target_type)) throw new ApiRequestError('This kind of report has nothing to remove');
    // Deleting something that is already gone is not an error: the goal is reached.
    const { error: removeError } = await admin.from(REMOVABLE_TARGET_TABLES[report.target_type]).delete().eq('id', report.target_id);
    if (removeError) throw new Error('reported content removal failed');
    // Every open report about the removed item is answered by its removal.
    const { data: closedRows, error: closeError } = await admin
      .from('content_reports').update(closing)
      .eq('target_type', report.target_type).eq('target_id', report.target_id).eq('status', 'open')
      .select('id');
    if (closeError) throw new Error('report close failed');
    return NextResponse.json({ ok: true, closed: (closedRows ?? []).length }, { headers: NO_STORE });
  }

  // The status filter makes two moderators closing the same report at once safe.
  const { data: closedRows, error: closeError } = await admin
    .from('content_reports').update(closing).eq('id', report.id).eq('status', 'open').select('id');
  if (closeError) throw new Error('report close failed');
  if ((closedRows ?? []).length === 0) return NextResponse.json({ error: 'report already closed' }, { status: 409, headers: NO_STORE });
  return NextResponse.json({ ok: true, closed: 1 }, { headers: NO_STORE });
}
