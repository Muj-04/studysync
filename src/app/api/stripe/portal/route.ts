import { apiErrorResponse, readJsonObject } from '@/lib/api/request';
import { resolveAuthUser } from '@/lib/billing/requestUser';
import Stripe from 'stripe';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';

// Where Stripe sends the user back. A fixed list: the page is never taken from the request.
const RETURN_PATHS = { pricing: '/pricing', settings: '/settings' } as const;

/**
 * Opens Stripe's Billing Portal for the signed-in user: payment method,
 * invoices, cancel. Before this route the portal could only be reached as a
 * side effect of clicking another plan's "Get ..." button.
 */
export async function POST(req: NextRequest) {
  try {
    const { returnTo } = await readJsonObject(req);
    const returnPath = typeof returnTo === 'string' && Object.hasOwn(RETURN_PATHS, returnTo)
      ? RETURN_PATHS[returnTo as keyof typeof RETURN_PATHS] : RETURN_PATHS.pricing;

    const authed = await resolveAuthUser(req);
    if (!authed?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data: subscription, error } = await admin.from('subscriptions')
      .select('stripe_customer_id').eq('user_id', authed.id).maybeSingle();
    if (error) throw error;
    // A plan without a Stripe customer was not bought here (a referral reward, a plan given by the team).
    if (!subscription?.stripe_customer_id) {
      return NextResponse.json({ error: 'There is no paid subscription on this account to manage.' }, { status: 404 });
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2026-05-27.dahlia' });
    const origin = process.env.NEXT_PUBLIC_APP_URL ?? req.nextUrl.origin;
    const portal = await stripe.billingPortal.sessions.create({
      customer: subscription.stripe_customer_id, return_url: `${origin}${returnPath}`,
    });
    return NextResponse.json({ url: portal.url });
  } catch (err) {
    console.error('[stripe/portal] error:', err);
    return apiErrorResponse(err);
  }
}
