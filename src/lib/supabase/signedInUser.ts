'use client';
import { isAuthApiError, isAuthSessionMissingError, type SupabaseClient, type User } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/client';

/**
 * Who is signed in, for deciding what a page shows.
 *
 * `auth.getUser()` asks the auth server, so a network blip (flaky Wi-Fi,
 * a VPN, an installed PWA waking up) returns no user even though the
 * person is still signed in. Pages that treated that as "signed out"
 * sent people to /login, which then bounced them to the Dashboard.
 *
 * This returns the server's answer when it has one. When the server
 * couldn't be reached it falls back to the session stored on this
 * device. It only returns null when the person really is signed out:
 * no stored session, or the server rejected the session.
 *
 * The result only drives the UI. Data access is still checked by the
 * server and by row-level security.
 *
 * Same `{ data: { user } }` shape as `auth.getUser()` so call sites
 * stay unchanged.
 */
export async function getSignedInUser(client?: SupabaseClient): Promise<{ data: { user: User | null } }> {
  const sb = client ?? createClient();
  const { data, error } = await sb.auth.getUser();
  if (data.user) return { data: { user: data.user } };
  if (!error || isAuthSessionMissingError(error) || rejectedByServer(error)) return { data: { user: null } };
  const { data: { session } } = await sb.auth.getSession();
  return { data: { user: session?.user ?? null } };
}

function rejectedByServer(error: unknown): boolean {
  if (!isAuthApiError(error)) return false;
  return error.status === 400 || error.status === 401 || error.status === 403;
}

/** /login that comes back to the current page after signing in. */
export function loginPathForCurrentPage(): string {
  if (typeof window === 'undefined') return '/login';
  const here = window.location.pathname + window.location.search;
  return here && here !== '/' ? `/login?redirect=${encodeURIComponent(here)}` : '/login';
}
