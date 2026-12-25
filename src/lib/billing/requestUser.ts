import { bearerToken } from '@/lib/api/request';
import type { NextRequest } from 'next/server';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';

// Resolve the caller from a Bearer access_token first, falling back to
// the @supabase/ssr cookie session — same pattern as /api/room/leave
// and /api/referral/process. Never trust user_id/email from the body:
// before this gate, an attacker could open a checkout session whose
// metadata pointed at any other user's account, and the webhook would
// faithfully promote that account on payment success.
export async function resolveAuthUser(req: NextRequest): Promise<{ id: string; email: string | null } | null> {
  const bearer = bearerToken(req);
  if (bearer) {
    const anon = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    );
    const { data: { user } } = await anon.auth.getUser(bearer);
    if (user?.id) return { id: user.id, email: user.email ?? null };
  }
  const cookieStore = await cookies();
  const sessionClient = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { cookies: { getAll() { return cookieStore.getAll(); }, setAll() {} } },
  );
  const { data: { user } } = await sessionClient.auth.getUser();
  return user?.id ? { id: user.id, email: user.email ?? null } : null;
}
