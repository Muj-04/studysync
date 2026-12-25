import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';

/** A checkout cannot be opened right now, for a reason the user can be told. */
export class CheckoutUnavailableError extends Error {}

/** How long a reservation without a Stripe session may still belong to a request in flight. */
const IN_FLIGHT_SECONDS = 120;
const ATTEMPT_LIFETIME_SECONDS = 3600; // set by reserve_checkout_attempt

export async function prepareCheckout(admin: SupabaseClient, stripe: Stripe, user: { id: string; email: string }, plan: string, billing: string, origin: string) {
  const { data: subscription, error } = await admin.from('subscriptions')
    .select('stripe_subscription_id,stripe_customer_id').eq('user_id', user.id).maybeSingle();
  if (error) throw error;
  if (subscription?.stripe_subscription_id) {
    const existing = await stripe.subscriptions.retrieve(subscription.stripe_subscription_id);
    if (!['canceled', 'incomplete_expired'].includes(existing.status)) {
      const customer = typeof existing.customer === 'string' ? existing.customer : existing.customer.id;
      const portal = await stripe.billingPortal.sessions.create({ customer, return_url: `${origin}/pricing` });
      return { url: portal.url };
    }
  }
  // A completed attempt may precede its webhook: never open a second checkout then.
  const { data: previous, error: previousError } = await admin.from('billing_checkout_attempts')
    .select('attempt_id,plan,billing,expires_at,stripe_session_id').eq('user_id', user.id).maybeSingle();
  if (previousError) throw previousError;
  const previousSession = previous?.stripe_session_id ? await stripe.checkout.sessions.retrieve(previous.stripe_session_id) : null;
  if (previousSession?.status === 'complete' && previousSession.subscription) {
    const id = typeof previousSession.subscription === 'string' ? previousSession.subscription : previousSession.subscription.id;
    const sub = await stripe.subscriptions.retrieve(id);
    if (!['canceled', 'incomplete_expired'].includes(sub.status)) {
      const customer = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
      return { url: (await stripe.billingPortal.sessions.create({ customer, return_url: `${origin}/pricing` })).url };
    }
  }
  // The user opened a checkout, went back and chose another plan or billing
  // period. The reservation allows one open checkout per account, so close
  // the earlier one first. (Before, this ended in "Internal server error" for
  // up to an hour.) Closing it at Stripe comes first: two payable checkouts
  // for one account could both be paid.
  const now = Math.floor(Date.now() / 1000);
  if (previous && Number(previous.expires_at) > now && (previous.plan !== plan || previous.billing !== billing)) {
    if (previousSession?.status === 'open') {
      try { await stripe.checkout.sessions.expire(previousSession.id); }
      catch { throw new CheckoutUnavailableError('Your earlier checkout could not be closed. If you just paid, your plan updates in a moment. Otherwise try again in a minute.'); }
    } else if (previousSession?.status === 'complete') {
      throw new CheckoutUnavailableError('Your payment is being confirmed. Your plan updates in a moment.');
    } else if (!previousSession && Number(previous.expires_at) - ATTEMPT_LIFETIME_SECONDS > now - IN_FLIGHT_SECONDS) {
      // Reserved moments ago and no Stripe session yet: another request (a
      // double click, a second tab) may be creating it right now.
      throw new CheckoutUnavailableError('Another checkout is being prepared. Try again in a minute.');
    }
    const { error: releaseError } = await admin.from('billing_checkout_attempts')
      .update({ expires_at: 0 }).eq('user_id', user.id).eq('attempt_id', previous.attempt_id);
    if (releaseError) throw releaseError;
  }
  const { data, error: reservationError } = await admin.rpc('reserve_checkout_attempt', {
    p_user_id: user.id, p_plan: plan, p_billing: billing, p_email: user.email, p_origin: origin,
  });
  if (reservationError) {
    // Two requests at the same moment: the other one reserved first.
    if (/existing checkout is still open/i.test(reservationError.message)) {
      throw new CheckoutUnavailableError('Another checkout is still open for your account. Try again in a minute.');
    }
    throw new Error(reservationError.message);
  }
  const attempt = data?.[0] as { attempt_id: string; email: string; return_origin: string; expires_at: number; stripe_session_id: string | null } | undefined;
  if (!attempt) throw new Error('Could not reserve checkout');
  if (attempt.stripe_session_id) {
    const session = await stripe.checkout.sessions.retrieve(attempt.stripe_session_id);
    if (session.status === 'open' && session.url) return { url: session.url };
    throw new CheckoutUnavailableError('Your checkout is being processed or has expired. Try again in a few minutes.');
  }
  return { attempt, customerId: subscription?.stripe_customer_id as string | undefined };
}
