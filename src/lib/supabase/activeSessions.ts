import { sb, userId } from './dbShared';
import { getMyPrivateProfile } from './profiles';

// ── Active Sessions (single-session enforcement for premium/pro) ──────────────

export const SESSION_STORAGE_KEY = 'studysync_session_id';

export function getOrCreateSessionId(): string {
  if (typeof window === 'undefined') return '';
  let id = localStorage.getItem(SESSION_STORAGE_KEY);
  if (!id) {
    id = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : ([1e7].toString() + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, c =>
          (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16)
        );
    localStorage.setItem(SESSION_STORAGE_KEY, id);
  }
  return id;
}

/** Paid accounts may be signed in on this many devices at the same time. */
export const MAX_ACTIVE_DEVICES = 3;
const SESSION_EXPIRY_MS = 24 * 60 * 60 * 1000;

// 'ok'        — safe to proceed (this device is known, or fewer than MAX_ACTIVE_DEVICES others are active)
// 'conflict'  — MAX_ACTIVE_DEVICES other devices are already active; continuing signs out the oldest
// 'free_user' — user is on free plan (or VIP — VIP bypasses every limit), no enforcement needed
export async function checkActiveSession(sessionId: string): Promise<'ok' | 'conflict' | 'free_user'> {
  const uid = await userId(); if (!uid) return 'free_user';

  const profile = await getMyPrivateProfile();
  if (!profile || profile.plan === 'free' || profile.is_vip) return 'free_user';

  const { data: sessions } = await sb()
    .from('active_sessions').select('session_id, last_seen, revoked').eq('user_id', uid);
  const cutoff = Date.now() - SESSION_EXPIRY_MS;
  const others = (sessions ?? []).filter((s) =>
    s.session_id !== sessionId && !s.revoked && new Date(s.last_seen).getTime() > cutoff);
  return others.length >= MAX_ACTIVE_DEVICES ? 'conflict' : 'ok';
}

// Register this device, then sign out the oldest devices beyond MAX_ACTIVE_DEVICES.
export async function registerSession(sessionId: string, deviceInfo: string): Promise<void> {
  const uid = await userId(); if (!uid) return;
  const now = new Date().toISOString();
  await sb().from('active_sessions').upsert(
    { user_id: uid, session_id: sessionId, device_info: deviceInfo, last_seen: now, revoked: false },
    { onConflict: 'user_id,session_id' },
  );
  const { data: sessions } = await sb()
    .from('active_sessions').select('session_id, last_seen, revoked').eq('user_id', uid);
  const cutoff = Date.now() - SESSION_EXPIRY_MS;
  const active = (sessions ?? [])
    .filter((s) => !s.revoked && new Date(s.last_seen).getTime() > cutoff)
    .sort((a, b) => (a.session_id === sessionId ? -1 : b.session_id === sessionId ? 1 : 0)
      || new Date(b.last_seen).getTime() - new Date(a.last_seen).getTime());
  const extra = active.slice(MAX_ACTIVE_DEVICES).map((s) => s.session_id);
  if (extra.length) {
    await sb().from('active_sessions').update({ revoked: true }).eq('user_id', uid).in('session_id', extra);
  }
}

export async function updateSessionLastSeen(sessionId: string): Promise<void> {
  const uid = await userId(); if (!uid) return;
  await sb().from('active_sessions')
    .update({ last_seen: new Date().toISOString() })
    .eq('user_id', uid).eq('session_id', sessionId).eq('revoked', false);
}

/** Forget this device only (sign-out on this device). */
export async function removeActiveSession(sessionId?: string): Promise<void> {
  const uid = await userId(); if (!uid) return;
  let query = sb().from('active_sessions').delete().eq('user_id', uid);
  if (sessionId) query = query.eq('session_id', sessionId);
  await query;
}
