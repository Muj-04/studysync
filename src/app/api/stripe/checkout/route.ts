import { apiErrorResponse, readJsonObject } from '@/lib/api/request';
import { CheckoutUnavailableError, prepareCheckout } from '@/lib/billing/checkout';
import { resolveAuthUser } from '@/lib/billing/requestUser';
import Stripe from 'stripe';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';

function getStripe() {
  return new Stripe(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: '2026-05-27.dahlia',
  });
}

const PLAN_CONFIG = {
  premium: {
    monthly: { amount: 499,  label: 'StudySync Premium (Monthly)' },
    yearly:  { amount: 3900, label: 'StudySync Premium (Yearly)'  },
  },
  pro: {
    monthly: { amount: 1399,  label: 'StudySync Pro (Monthly)' },
    yearly:  { amount: 10900, label: 'StudySync Pro (Yearly)'  },
  },
} as const;

export async function POST(req: NextRequest) {
  try {
    const { plan, billing } = await readJsonObject(req);

    if ((plan !== 'premium' && plan !== 'pro') || (billing !== 'monthly' && billing !== 'yearly')) {
      return NextResponse.json({ error: 'Invalid plan or billing cycle' }, { status: 400 });
    }

    const config = PLAN_CONFIG[plan][billing];

    const authed = await resolveAuthUser(req);
    if (!authed?.id || !authed.email) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const userId = authed.id;
    const email  = authed.email;

    const origin = process.env.NEXT_PUBLIC_APP_URL ?? req.nextUrl.origin;
    const stripe = getStripe();
    const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const prepared = await prepareCheckout(admin, stripe, { id: userId, email }, plan, billing, origin);
    if ('url' in prepared) return NextResponse.json({ url: prepared.url });
    const { attempt, customerId } = prepared;

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      ...(customerId ? { customer: customerId } : { customer_email: attempt.email }),
      expires_at: attempt.expires_at,
      subscription_data: { metadata: { userId, plan, billing } },
      line_items: [
        {
          price_data: {
            currency: 'usd',
            product_data: {
              name: config.label,
              description: `StudySync ${plan} plan — billed ${billing}`,
            },
            unit_amount: config.amount,
            recurring: { interval: billing === 'yearly' ? 'year' : 'month' },
          },
          quantity: 1,
        },
      ],
      success_url: `${attempt.return_origin}/pricing?success=true&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${attempt.return_origin}/pricing?canceled=true`,
      metadata: { userId, plan, billing },
      allow_promotion_codes: true,
    }, { idempotencyKey: `checkout:${attempt.attempt_id}` });

    const { error: saveError } = await admin.from('billing_checkout_attempts')
      .update({ stripe_session_id: session.id }).eq('user_id', userId).eq('attempt_id', attempt.attempt_id);
    if (saveError) throw saveError;

    return NextResponse.json({ url: session.url });
  } catch (err) {
    // Expected situations the user can act on: say what is going on instead
    // of "Internal server error".
    if (err instanceof CheckoutUnavailableError) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error('[stripe/checkout] error:', err);
    return apiErrorResponse(err);
  }
}
