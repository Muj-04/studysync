import { serverRecordingRecoveryEnabled } from './serverRecordingAdapter';
import { checkedRoomStroke } from '@/lib/roomStrokes';
import { saveRecording, deleteRecording, recoverRecordings, renameRecording } from './recordingRecovery';
import { sb, userId } from './dbShared';
import type { VoiceNote } from '@/types';

// ── Room Voice Notes ─────────────────────────────────────────────────────────

export async function saveRoomVoiceNote(roomId: string, note: VoiceNote, expectedOwner?: string): Promise<string | null> {
  return saveRecording('room', roomId, note, expectedOwner);
}

export async function fetchRoomVoiceNotes(roomId: string): Promise<Array<{
  id: string; pageNumber: number | string;
  duration: number; title?: string; audioUrl?: string; timestamp: string;
}>> {
  await recoverRecordings('room', roomId);
  const { data, error, count } = await sb()
    .from('room_voice_notes')
    .select('id, page_number, duration, title, audio_url, timestamp', { count: 'exact' })
    .eq('room_id', roomId)
    .order('timestamp', { ascending: false });
  if (error) throw new Error(error.message);
  // Never use a capped response as evidence that omitted rows were deleted.
  if (count === null || count !== (data ?? []).length) throw new Error('Room snapshot is incomplete.');
  return (data ?? []).map((r) => ({
    id: r.id,
    pageNumber: isNaN(Number(r.page_number)) ? r.page_number : Number(r.page_number),
    duration: r.duration,
    title: r.title ?? undefined,
    audioUrl: r.audio_url ?? undefined,
    timestamp: r.timestamp,
  }));
}

export async function fetchSingleRoomVoiceNote(noteId: string, roomId: string): Promise<{
  id: string; pageNumber: number | string;
  duration: number; title?: string; audioUrl?: string; timestamp: string;
} | null> {
  const { data, error } = await sb()
    .from('room_voice_notes')
    .select('id, page_number, duration, title, audio_url, timestamp')
    .eq('id', noteId)
    .eq('room_id', roomId)
    .maybeSingle();
  if (error || !data) { console.error('[DB] fetchSingleRoomVoiceNote error:', error?.message); return null; }
  return {
    id: data.id,
    pageNumber: isNaN(Number(data.page_number)) ? data.page_number : Number(data.page_number),
    duration: data.duration,
    title: data.title ?? undefined,
    audioUrl: data.audio_url ?? undefined,
    timestamp: data.timestamp,
  };
}

export async function saveRoomBlankPage(
  roomId: string,
  page: { id: string; insertAfterPage: number; bgTheme: 'white' | 'dark'; createdAt: number },
): Promise<void> {
  const uid = await userId(); if (!uid) throw new Error('Sign in to save room pages.');
  const { error } = await sb().from('room_blank_pages').upsert({
    id: page.id,
    room_id: roomId,
    insert_after_page: page.insertAfterPage,
    bg_theme: page.bgTheme,
    created_at: page.createdAt,
    created_by: uid,
  }, { onConflict: 'id' });
  if (error) throw new Error(error.message);
}

export async function fetchRoomBlankPages(
  roomId: string,
): Promise<Array<{ id: string; insertAfterPage: number; bgTheme: 'white' | 'dark'; createdAt: number }>> {
  const { data, error, count } = await sb()
    .from('room_blank_pages')
    .select('id, insert_after_page, bg_theme, created_at', { count: 'exact' })
    .eq('room_id', roomId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  // Never use a capped response as evidence that omitted rows were deleted.
  if (count === null || count !== (data ?? []).length) throw new Error('Room snapshot is incomplete.');
  return (data ?? []).map((r) => ({
    id: r.id,
    insertAfterPage: r.insert_after_page as number,
    bgTheme: (r.bg_theme === 'dark' ? 'dark' : 'white') as 'white' | 'dark',
    createdAt: r.created_at as number,
  }));
}

export async function deleteRoomVoiceNote(noteId: string, roomId: string): Promise<void> {
  return deleteRecording('room', roomId, noteId);
}

export async function updateRoomVoiceNoteTitle(noteId: string, title: string | undefined, expectedOwner?: string): Promise<void> {
  if (serverRecordingRecoveryEnabled()) return renameRecording(noteId, title, expectedOwner);
  const uid = await userId();
  if (!uid) throw new Error('Sign in to rename room voice notes.');
  const { data, error } = await sb().from('room_voice_notes')
    .update({ title: title ?? null }).eq('id', noteId).eq('user_id', uid)
    .select('id').maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error('This recording could not be renamed.');
}

export async function saveRoomDrawing(roomId: string, pageNumber: number, data: string): Promise<void> {
  const { error } = await sb().from('room_drawings').upsert(
    { room_id: roomId, page_number: pageNumber, data, updated_at: new Date().toISOString() },
    { onConflict: 'room_id,page_number' },
  );
  if (error) console.error('[DB] saveRoomDrawing error:', error.message);
}

export async function fetchRoomDrawing(roomId: string, pageNumber: number): Promise<string | null> {
  const { data, error } = await sb()
    .from('room_drawings')
    .select('data')
    .eq('room_id', roomId)
    .eq('page_number', pageNumber)
    .maybeSingle();
  if (error) { console.error('[DB] fetchRoomDrawing error:', error.message); return null; }
  return data?.data ?? null;
}

export async function fetchAllRoomDrawings(roomId: string): Promise<Array<{ pageNumber: number; data: string }>> {
  const { data, error } = await sb()
    .from('room_drawings')
    .select('page_number, data')
    .eq('room_id', roomId);
  if (error) { console.error('[DB] fetchAllRoomDrawings error:', error.message); return []; }
  return (data ?? []).map((row) => ({ pageNumber: row.page_number as number, data: row.data as string }));
}

// ── Room strokes (append-only stroke log) ────────────────────────────────────
//
// Replaces the room_drawings PNG-snapshot model. Every completed stroke is
// one row in room_strokes; the canvas is a derived view computed by replaying
// strokes in `seq` order. Bugs A and B both stem from the old snapshot model
// — see supabase/migrations/2026-06-29_room_strokes.sql for the full why.
//
// The `stroke` JSON is shaped by the client and replayed verbatim on every
// canvas — keep it small (no bitmaps, just a points list).

export interface RoomStrokePayload {
  /** Server-assigned ordering; absent only while a local stroke is pending. */
  seq?: number;
  id:             string;
  tool:           'pen' | 'eraser' | 'line';
  penType:        'normal' | 'marker' | 'highlighter';
  color:          string;
  size:           number;
  points:         Array<{ x: number; y: number }>;
  /** 'destination-out' for eraser; 'source-over' (or omitted) for paint. */
  compositeMode?: 'source-over' | 'destination-out';
  /** Logical canvas dimensions at draw time. Used to scale point
   *  coordinates when replaying on a viewer with different zoom/DPR. */
  canvasW:        number;
  canvasH:        number;
}

export interface RoomStrokeRow {
  id:        string;
  pageKey:   string;
  userId:    string;
  seq:       number;
  stroke:    RoomStrokePayload;
  createdAt: string;
}

/**
 * Fetch every stroke for a room, ordered by seq (replay order).
 * Pass `sinceSeq` to fetch only strokes newer than a known seq —
 * the reconnect reconciliation path uses this to catch up after
 * a dropped realtime broadcast.
 */
export async function fetchAllRoomStrokes(roomId: string, sinceSeq?: number): Promise<RoomStrokeRow[]> {
  const rows: RoomStrokeRow[] = [];
  let cursor = sinceSeq ?? 0;
  while (true) {
    const { data, error } = await sb().from('room_strokes')
      .select('id,page_key,user_id,seq,stroke,created_at').eq('room_id', roomId)
      .gt('seq', cursor).order('seq', { ascending: true }).limit(500);
    if (error) throw new Error(`Could not load room strokes: ${error.message}`);
    if (!data?.length) break;
    for (const row of data) {
      // A row that is not a drawable stroke is skipped, never replayed (see checkedRoomStroke).
      const stroke = checkedRoomStroke({ ...(row.stroke as object), seq: Number(row.seq) }, String(row.id));
      if (stroke) rows.push({ id: row.id, pageKey: row.page_key, userId: row.user_id, seq: Number(row.seq), stroke, createdAt: row.created_at });
    }
    const next = Number(data[data.length - 1].seq);
    if (next <= cursor) throw new Error('Room stroke cursor did not advance');
    cursor = next;
  }
  return rows;
}

// Answers that will be the same however often the stroke is sent again:
// not a member / signed out for good (42501), the room or account is gone
// (23503), a missing field (23502), and the database's own stroke checks
// (RMS01: the room has ended, RMS02: not a valid stroke).
const REFUSED = new Set(['42501', '23503', '23502', 'RMS01', 'RMS02']);

/**
 * Save one stroke, once, and say what to do if that failed: 'retry' when it
 * may work later (no connection, timeout, expired session), 'refused' when it
 * never will. The row id is the stroke id, so sending a stroke again whose
 * first answer was lost stores it once.
 */
export async function sendRoomStroke(roomId: string, pageKey: string, stroke: RoomStrokePayload): Promise<{ seq: number } | { error: 'retry' | 'refused' }> {
  const client = sb();
  const { data: sess } = await client.auth.getSession();
  const uid = sess.session?.user?.id ?? null;
  if (!uid) return { error: 'retry' };
  const { data, error } = await client.from('room_strokes')
    .insert({ id: stroke.id, room_id: roomId, page_key: pageKey, user_id: uid, stroke })
    .select('seq').single();
  if (!error) return { seq: Number(data.seq) };
  const code = (error as { code?: string }).code ?? '';
  if (code === '23505') {
    const { data: existing } = await client.from('room_strokes').select('seq').eq('id', stroke.id).maybeSingle();
    if (existing) return { seq: Number(existing.seq) };
    return { error: 'retry' };
  }
  console.warn('[DB] room stroke not saved', { code, message: error.message, strokeId: stroke.id });
  return { error: REFUSED.has(code) ? 'refused' : 'retry' };
}

