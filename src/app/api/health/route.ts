import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Uptime check: is the app serving, and can it reach the database?
 * Read by .github/workflows/uptime.yml. Returns no data beyond ok/latency.
 */
export async function GET() {
  const started = Date.now();
  const headers = { 'Cache-Control': 'no-store' };
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) return NextResponse.json({ ok: false, db: 'not configured' }, { status: 503, headers });
    const admin = createClient(url, key, { auth: { persistSession: false } });
    const { error } = await admin.from('plan_limits').select('plan').limit(1);
    const latencyMs = Date.now() - started;
    if (error) return NextResponse.json({ ok: false, db: 'error', latencyMs }, { status: 503, headers });
    return NextResponse.json({ ok: true, db: 'ok', latencyMs }, { headers });
  } catch {
    return NextResponse.json({ ok: false, db: 'unreachable', latencyMs: Date.now() - started }, { status: 503, headers });
  }
}
