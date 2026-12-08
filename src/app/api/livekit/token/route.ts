import { apiErrorResponse, bearerToken, readJsonObject, isUuid } from '@/lib/api/request';
import { AccessToken } from 'livekit-server-sdk';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try { return await handlePost(req); } catch (error) { return apiErrorResponse(error); }
}

async function handlePost(req: NextRequest) {
  const { LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_URL } = process.env;
  if (!LIVEKIT_API_KEY || !LIVEKIT_API_SECRET || !LIVEKIT_URL) {
    return NextResponse.json({ error: 'Voice chat not configured' }, { status: 503 });
  }

  // Verify the caller is an authenticated Supabase user
  const bearer = bearerToken(req);
  if (!bearer) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const sb = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  );
  const { data: { user }, error: authErr } = await sb.auth.getUser(bearer);
  if (authErr || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let roomId: unknown, identity: unknown, name: unknown;
  try {
    ({ roomId, identity, name } = await readJsonObject(req));
  } catch (error) {
    return apiErrorResponse(error);
  }

  if (!isUuid(roomId) || typeof identity !== 'string' || (name !== undefined && (typeof name !== 'string' || name.length > 128))) {
    return NextResponse.json({ error: 'Invalid roomId, identity or name' }, { status: 400 });
  }

  // identity must match the authenticated user — prevents impersonation
  if (identity !== user.id) {
    return NextResponse.json({ error: 'Identity mismatch' }, { status: 403 });
  }

  // Membership check — voice tokens are only issued to users who have
  // already joined the room. joinRoom() runs during RoomClient init
  // (RoomClient.tsx:525) so by the time useVoiceChat.join() fires this
  // request, room_members has the row. Without this check, any
  // authenticated user could mint a livekit token for any roomId after
  // enumerating study_rooms.
  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
  const { data: membership, error: membershipError } = await admin
    .from('room_members')
    .select('user_id')
    .eq('room_id', roomId)
    .eq('user_id', user.id)
    .maybeSingle();
  if (membershipError) throw membershipError;
  if (!membership) {
    return NextResponse.json({ error: 'Not a member of this room' }, { status: 403 });
  }

  // Closing or expiring a room can leave membership rows behind. Membership
  // alone must not allow a caller to mint a fresh voice token after it ends.
  const { data: room, error: roomError } = await admin
    .from('study_rooms')
    .select('status, expires_at')
    .eq('id', roomId)
    .maybeSingle();
  if (roomError) throw roomError;
  if (!room || room.status !== 'active'
    || (room.expires_at !== null && !(Date.parse(room.expires_at) > Date.now()))) {
    return NextResponse.json({ error: 'Room is no longer active' }, { status: 403 });
  }

  // The token must not outlive the room, and the name other members see comes
  // from the caller's profile, not from the request (no display-name spoofing).
  const MAX_TTL_SECONDS = 4 * 60 * 60;
  const remaining = room.expires_at === null ? MAX_TTL_SECONDS : Math.floor((Date.parse(room.expires_at) - Date.now()) / 1000);
  const ttlSeconds = Math.max(60, Math.min(MAX_TTL_SECONDS, remaining));
  const { data: profile } = await admin.from('profiles').select('username, handle').eq('id', user.id).maybeSingle();
  const displayName = (typeof profile?.username === 'string' && profile.username.trim())
    || (typeof profile?.handle === 'string' && profile.handle.trim())
    || 'Student';
  void name; // accepted for older clients, no longer used

  const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity,
    name: displayName.slice(0, 128),
    ttl: ttlSeconds,
  });
  at.addGrant({ roomJoin: true, room: roomId, canPublish: true, canSubscribe: true });

  return NextResponse.json({ token: await at.toJwt(), url: LIVEKIT_URL });
}
