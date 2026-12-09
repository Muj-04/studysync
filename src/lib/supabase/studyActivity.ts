import { displayDocumentName } from '@/lib/documentName';
import { requireDocumentGeneration, assertDocumentOwner } from './documentProtocol';
import { enqueueDocumentWrite } from '@/lib/persistence/documentQueue';
import { createSerialQueue } from '@/lib/persistence/serialQueue';
import { sb, userId } from './dbShared';

// ── Session State ─────────────────────────────────────────────────────────────

const enqueueSessionWrite = createSerialQueue();
let latestSessionRequest = 0;

async function saveSessionStateNow(uid: string, docId: string, virtualIndex: number) {
  const document_generation = await requireDocumentGeneration(uid, docId);
  await assertDocumentOwner(uid);
  const { error } = await sb().rpc('save_document_position_v2', {
    p_document_id: docId, p_generation: document_generation, p_virtual_index: virtualIndex,
  });
  if (error) throw error;
}

export async function fetchSessionState(): Promise<{ docId: string; virtualIndex: number } | null> {
  const uid = await userId(); if (!uid) return null;
  const { data } = await sb().from('session_state').select('doc_id, virtual_index').eq('user_id', uid).maybeSingle();
  if (!data?.doc_id) return null;
  return { docId: data.doc_id, virtualIndex: data.virtual_index ?? 0 };
}

// ── Dashboard aggregates ──────────────────────────────────────────────────────

type DashboardDoc = { id: string; name: string; voiceNoteCount: number; textNoteCount: number; bookmarkCount: number; drawingCount: number };
export type DashboardData = {
  docs: DashboardDoc[];
  totalDocuments: number;
  totalVoiceNotes: number;
  totalTextNotes: number;
  totalBookmarks: number;
  totalDrawings: number;
  recentBookmarks: { id: string; documentId: string; virtualIndex: number; label: string; docName: string }[];
};
type SummaryReply = {
  total_documents: number; total_voice: number; total_text: number; total_bookmarks: number; total_drawings: number;
  docs: { id: string; name: string; voice: number; text: number; bookmark: number; drawing: number }[];
  recent_bookmarks: { id: string; document_id: string; virtual_index: number; label: string; doc_name: string | null }[];
};

/** How many recent documents the dashboard lists. */
const DASHBOARD_DOCS = 10;

// Totals are counted in the database (dashboard_summary): fetching rows to count
// them in the browser hits PostgREST's 1000-row cap and undercounts big accounts.
// Counts only include rows of each document's current generation.
export async function fetchDashboardData(): Promise<DashboardData | null> {
  const uid = await userId();
  if (!uid) return null;

  const { data, error } = await sb().rpc('dashboard_summary', { p_doc_limit: DASHBOARD_DOCS, p_bookmark_limit: 6 });
  if (!error && data) {
    const r = data as SummaryReply;
    return {
      docs: r.docs.map((d) => ({
        id: d.id, name: displayDocumentName(d.id, d.name),
        voiceNoteCount: d.voice, textNoteCount: d.text, bookmarkCount: d.bookmark, drawingCount: d.drawing,
      })),
      totalDocuments: r.total_documents,
      totalVoiceNotes: r.total_voice,
      totalTextNotes: r.total_text,
      totalBookmarks: r.total_bookmarks,
      totalDrawings: r.total_drawings,
      recentBookmarks: r.recent_bookmarks.map((b) => ({
        id: b.id, documentId: b.document_id, virtualIndex: b.virtual_index, label: b.label,
        docName: b.doc_name === null ? 'Unknown' : displayDocumentName(b.document_id, b.doc_name),
      })),
    };
  }
  // Until the migration is on this database, fall back to head-only count
  // queries: exact totals without fetching rows. These can't filter by current
  // generation in one query, so they may include rows of an older copy.
  if (error && !isMissingFunction(error)) console.error('[DB] dashboard_summary error:', error.message);
  return fetchDashboardDataByCounts(uid);
}

function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return error.code === 'PGRST202' || error.code === '42883' || /could not find the function/i.test(error.message ?? '');
}

async function fetchDashboardDataByCounts(uid: string): Promise<DashboardData> {
  const count = (table: string, docId?: string) => {
    let q = sb().from(table).select('id', { count: 'exact', head: true }).eq('user_id', uid);
    if (docId) q = q.eq('document_id', docId);
    return q.then(({ count: n }) => n ?? 0);
  };
  const [docsRes, totalDocuments, totalVoiceNotes, totalTextNotes, totalBookmarks, totalDrawings, recentRes] = await Promise.all([
    sb().from('documents').select('id, name').eq('user_id', uid).order('updated_at', { ascending: false }).limit(DASHBOARD_DOCS),
    count('documents'), count('voice_notes'), count('text_notes'), count('bookmarks'), count('drawings'),
    sb().from('bookmarks').select('id, document_id, virtual_index, label').eq('user_id', uid).order('created_at', { ascending: false }).limit(6),
  ]);
  const docs = docsRes.data ?? [];
  const docs2 = await Promise.all(docs.map(async (d) => {
    const [voiceNoteCount, textNoteCount, bookmarkCount, drawingCount] = await Promise.all(
      ['voice_notes', 'text_notes', 'bookmarks', 'drawings'].map((t) => count(t, d.id)));
    return { id: d.id, name: displayDocumentName(d.id, d.name), voiceNoteCount, textNoteCount, bookmarkCount, drawingCount };
  }));
  const names: Record<string, string> = Object.fromEntries(docs2.map((d) => [d.id, d.name]));
  return {
    docs: docs2, totalDocuments, totalVoiceNotes, totalTextNotes, totalBookmarks, totalDrawings,
    recentBookmarks: (recentRes.data ?? []).map((b) => ({
      id: b.id, documentId: b.document_id, virtualIndex: b.virtual_index, label: b.label,
      docName: names[b.document_id] ?? 'Unknown',
    })),
  };
}

// ── Study Sessions ────────────────────────────────────────────────────────────

export async function startStudySession(docId: string): Promise<string | null> {
  const uid = await userId(); if (!uid) return null;
  const document_generation = await requireDocumentGeneration(uid, docId);
  await assertDocumentOwner(uid);
  const { data, error } = await sb().from('study_sessions')
    .insert({ user_id: uid, document_id: docId, document_generation })
    .select('id').single();
  if (error) { console.error('[DB] startStudySession error:', error.message); return null; }
  return data.id;
}

export async function endStudySession(sessionId: string): Promise<void> {
  const endedAt = new Date().toISOString();
  const { data: session } = await sb().from('study_sessions')
    .select('started_at').eq('id', sessionId).maybeSingle();
  if (!session) return;
  const durationSeconds = Math.round((Date.now() - new Date(session.started_at).getTime()) / 1000);
  if (durationSeconds < 10) {
    await sb().from('study_sessions').delete().eq('id', sessionId);
    return;
  }
  await sb().from('study_sessions').update({ ended_at: endedAt, duration_seconds: durationSeconds }).eq('id', sessionId);
}

export async function getStudyStreak(): Promise<number> {
  const uid = await userId(); if (!uid) return 0;
  const { data, error } = await sb().rpc('get_study_streak', { p_user_id: uid });
  if (error) { console.error('[DB] getStudyStreak error:', error.message); return 0; }
  return (data as number) ?? 0;
}

export async function getStudyTimeMap(docIds: string[]): Promise<Record<string, number>> {
  const uid = await userId(); if (!uid || !docIds.length) return {};
  const { data, error } = await sb().rpc('get_study_time_map', { p_user_id: uid, p_doc_ids: docIds });
  if (error) { console.error('[DB] getStudyTimeMap error:', error.message); return {}; }
  const map: Record<string, number> = {};
  for (const r of (data ?? []) as Array<{ document_id: string; total_seconds: number }>) {
    map[r.document_id] = r.total_seconds;
  }
  return map;
}

export async function getTodayStudySeconds(): Promise<number> {
  const uid = await userId(); if (!uid) return 0;
  const { data } = await sb().rpc('get_today_study_seconds', { p_user_id: uid });
  return (data as number) ?? 0;
}


/** Share the document lifetime with collection writes and deletion. */
export function saveSessionState(docId: string, virtualIndex: number): Promise<void> {
  const request = ++latestSessionRequest;
  // Capture identity before waiting for document writes. Settle auth failures
  // immediately so even a rejected document enqueue leaves no orphan rejection.
  const requestedOwner = userId().then(
    uid => ({ uid, error: undefined }),
    (error: unknown) => ({ uid: null, error }),
  );
  return enqueueDocumentWrite(docId, async () => {
    const owner = await requestedOwner;
    if (owner.error) throw owner.error;
    const uid = owner.uid;
    if (!uid || request !== latestSessionRequest) return;
    // Session state is one row per account, so writes for different documents
    // must also serialize. Skip stale requests delayed by either queue.
    return enqueueSessionWrite(uid, async () => {
      const currentUid = await userId();
      if (currentUid !== uid || request !== latestSessionRequest) return;
      await saveSessionStateNow(uid, docId, virtualIndex);
    });
  });
}
