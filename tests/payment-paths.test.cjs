// The payment path, end to end inside the test process:
//   signed Stripe event -> webhook route -> billing code -> database functions
//   -> the plan on the user's profile,
// and the checkout route down to what is sent to Stripe.
//
// Real: the routes, src/lib/billing, Stripe's own signature check, and the
// database schema with all migrations (as the service role, like production).
// Stand-ins: the Stripe network calls and the HTTP layer to Supabase.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const RealStripe = require('stripe');
const { loadSource } = require('./load-source.cjs');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');
const { supabaseOver } = require('./helpers/pg-supabase.cjs');

const WEBHOOK_SECRET = 'whsec_only_for_this_test';
const APP_URL = 'https://app.example';
// Used only for its signature code; it never makes a network call.
const stripeLibrary = new RealStripe('sk_test_placeholder_never_sent');

const json = (body, options) => ({ body, status: options?.status ?? 200 });
const ENV = {
  STRIPE_SECRET_KEY: 'sk_test_placeholder_never_sent', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  NEXT_PUBLIC_SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: 'placeholder', NEXT_PUBLIC_APP_URL: APP_URL,
};

let db;
const previousEnv = {};
before(async () => {
  for (const [key, value] of Object.entries(ENV)) { previousEnv[key] = process.env[key]; process.env[key] = value; }
  db = await migratedDb();
});
after(async () => {
  for (const [key, value] of Object.entries(previousEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await db.close();
});

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const planOf = async (userId) => (await one('SELECT plan FROM public.profiles WHERE id = $1', [userId])).plan;
const subscriptionOf = (userId) => one('SELECT plan, status, stripe_customer_id, stripe_subscription_id, billing_plan FROM public.subscriptions WHERE user_id = $1', [userId]);

// ── webhook ─────────────────────────────────────────────────────────────────
// What Stripe would answer for subscriptions.retrieve.
const stripeSubscriptions = new Map();
function webhookRoute() {
  return loadSource('src/app/api/stripe/webhook/route.ts', {
    'next/server': { NextResponse: { json } },
    '@supabase/supabase-js': { createClient: () => supabaseOver(db) },
    stripe: { default: class {
      constructor() {
        this.webhooks = stripeLibrary.webhooks;
        this.subscriptions = { retrieve: async (id) => { const sub = stripeSubscriptions.get(id); if (!sub) throw new Error(`No such subscription: ${id}`); return sub; } };
      }
    } },
  });
}
function signed(event, { secret = WEBHOOK_SECRET, timestamp, body } = {}) {
  const payload = JSON.stringify(event);
  const header = stripeLibrary.webhooks.generateTestHeaderString({ payload, secret, ...(timestamp ? { timestamp } : {}) });
  return new Request('http://localhost/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': header }, body: body ?? payload });
}
const checkoutCompleted = (id, userId, plan, subscription, customer) => ({
  id, object: 'event', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
  data: { object: { id: `cs_${id}`, object: 'checkout.session', mode: 'subscription', subscription, customer, metadata: { userId, plan, billing: 'monthly' } } },
});
const subscriptionEvent = (id, type, subscription, created) => ({
  id, object: 'event', type, created: created ?? Math.floor(Date.now() / 1000), data: { object: { id: subscription, object: 'subscription' } },
});
const stripeSubscription = (id, userId, plan, status, customer, created = 1_700_000_000) =>
  ({ id, object: 'subscription', customer, status, created, metadata: { userId, plan, billing: 'monthly' } });

test('a signed "checkout completed" event gives the user the plan they paid for', async () => {
  const { POST } = webhookRoute();
  const user = await makeUser(db);
  assert.equal(await planOf(user), 'free');
  stripeSubscriptions.set('sub_paid', stripeSubscription('sub_paid', user, 'premium', 'active', 'cus_paid'));

  const response = await POST(signed(checkoutCompleted('evt_paid', user, 'premium', 'sub_paid', 'cus_paid')));
  assert.deepEqual(response, { body: { received: true }, status: 200 });
  assert.equal(await planOf(user), 'premium');
  assert.deepEqual(await subscriptionOf(user), {
    plan: 'premium', status: 'active', stripe_customer_id: 'cus_paid', stripe_subscription_id: 'sub_paid', billing_plan: 'premium',
  });
  assert.equal((await one(`SELECT count(*)::int AS n FROM public.billing_events WHERE event_id = 'evt_paid'`)).n, 1);
  assert.equal((await one('SELECT count(*)::int AS n FROM public.billing_reconciliation_leases')).n, 0, 'the lease is released');

  // Stripe delivers events more than once: the second delivery changes nothing.
  assert.equal((await POST(signed(checkoutCompleted('evt_paid', user, 'premium', 'sub_paid', 'cus_paid')))).status, 200);
  assert.equal((await one('SELECT count(*)::int AS n FROM public.billing_events')).n, 1);
});

test('an event that is not signed with the webhook secret changes nothing', async () => {
  const { POST } = webhookRoute();
  const user = await makeUser(db);
  stripeSubscriptions.set('sub_forged', stripeSubscription('sub_forged', user, 'pro', 'active', 'cus_forged'));
  const event = checkoutCompleted('evt_forged', user, 'pro', 'sub_forged', 'cus_forged');
  const eventsBefore = (await one('SELECT count(*)::int AS n FROM public.billing_events')).n;

  // Signed with a different secret.
  const wrongSecret = await POST(signed(event, { secret: 'whsec_someone_elses' }));
  assert.deepEqual(wrongSecret, { body: { error: 'Invalid signature' }, status: 400 });
  // A valid signature for other content: the body was changed after signing.
  const tampered = await POST(signed(checkoutCompleted('evt_harmless', user, 'premium', 'sub_forged', 'cus_forged'), { body: JSON.stringify(event) }));
  assert.equal(tampered.status, 400);
  // A correctly signed event replayed ten minutes later (Stripe's tolerance is five).
  const stale = await POST(signed(event, { timestamp: Math.floor(Date.now() / 1000) - 600 }));
  assert.equal(stale.status, 400);

  assert.equal(await planOf(user), 'free');
  assert.equal(await subscriptionOf(user), undefined);
  assert.equal((await one('SELECT count(*)::int AS n FROM public.billing_events')).n, eventsBefore);
});

test('cancelling ends the paid plan; a later change of plan at Stripe is followed', async () => {
  const { POST } = webhookRoute();
  const user = await makeUser(db);
  stripeSubscriptions.set('sub_life', stripeSubscription('sub_life', user, 'premium', 'active', 'cus_life'));
  await POST(signed(checkoutCompleted('evt_life_1', user, 'premium', 'sub_life', 'cus_life')));
  assert.equal(await planOf(user), 'premium');

  // The plan comes from what Stripe says now, not from the event's own copy.
  stripeSubscriptions.set('sub_life', stripeSubscription('sub_life', user, 'pro', 'active', 'cus_life'));
  assert.equal((await POST(signed(subscriptionEvent('evt_life_2', 'customer.subscription.updated', 'sub_life')))).status, 200);
  assert.equal(await planOf(user), 'pro');

  // A failed payment that Stripe has not given up on keeps access.
  stripeSubscriptions.set('sub_life', stripeSubscription('sub_life', user, 'pro', 'past_due', 'cus_life'));
  await POST(signed(subscriptionEvent('evt_life_3', 'customer.subscription.updated', 'sub_life')));
  assert.equal(await planOf(user), 'pro');

  stripeSubscriptions.set('sub_life', stripeSubscription('sub_life', user, 'pro', 'canceled', 'cus_life'));
  assert.equal((await POST(signed(subscriptionEvent('evt_life_4', 'customer.subscription.deleted', 'sub_life')))).status, 200);
  assert.equal(await planOf(user), 'free');
  const subscription = await subscriptionOf(user);
  assert.equal(subscription.plan, 'free');
  assert.equal(subscription.status, 'canceled');
});

test('an event for somebody else\'s subscription cannot move it to another account', async () => {
  const { POST } = webhookRoute();
  const owner = await makeUser(db);
  const other = await makeUser(db);
  stripeSubscriptions.set('sub_owner', stripeSubscription('sub_owner', owner, 'pro', 'active', 'cus_owner'));
  await POST(signed(checkoutCompleted('evt_owner_1', owner, 'pro', 'sub_owner', 'cus_owner')));

  // Stripe now reports the same subscription with another user in its metadata.
  stripeSubscriptions.set('sub_owner', stripeSubscription('sub_owner', other, 'pro', 'active', 'cus_owner'));
  const response = await POST(signed(subscriptionEvent('evt_owner_2', 'customer.subscription.updated', 'sub_owner')));
  assert.deepEqual(response, { body: { error: 'Handler error' }, status: 500 }, 'Stripe will retry; nothing is applied');
  assert.equal(await planOf(owner), 'pro');
  assert.equal(await planOf(other), 'free');
});

test('when Stripe cannot be asked, the event is refused so that Stripe retries it', async () => {
  const { POST } = webhookRoute();
  const user = await makeUser(db);
  const response = await POST(signed(checkoutCompleted('evt_unknown', user, 'premium', 'sub_missing_at_stripe', 'cus_x')));
  assert.equal(response.status, 500);
  assert.equal(await planOf(user), 'free');
  assert.equal((await one(`SELECT count(*)::int AS n FROM public.billing_events WHERE event_id = 'evt_unknown'`)).n, 0, 'not marked as handled');
  assert.equal((await one(`SELECT count(*)::int AS n FROM public.billing_reconciliation_leases WHERE subscription_id = 'sub_missing_at_stripe'`)).n, 0, 'the lease is released for the retry');
});

test('only the server can run the billing functions', async () => {
  const user = await makeUser(db);
  const asSignedInUser = (sql, params) => asUser(db, user, (tx) => tx.query(sql, params));
  const claim = await rejects(asSignedInUser(`SELECT public.claim_billing_reconciliation('sub_x', 'evt_x')`));
  assert.equal(claim.code, '42501');
  const commit = await rejects(asSignedInUser(
    `SELECT public.commit_billing_reconciliation('evt_x', 1, $1, 'pro', 'cus_x', 'sub_x', 'active', gen_random_uuid(), 1)`, [user]));
  assert.equal(commit.code, '42501');
  // A user cannot give themselves a plan directly either.
  await asUser(db, user, (tx) => tx.query(`UPDATE public.profiles SET plan = 'pro' WHERE id = $1`, [user])).catch(() => {});
  assert.equal(await planOf(user), 'free');
});

// ── checkout ────────────────────────────────────────────────────────────────
function checkoutRoute(user, stripe) {
  return loadSource('src/app/api/stripe/checkout/route.ts', {
    'next/server': { NextResponse: { json } },
    '@supabase/supabase-js': { createClient: () => supabaseOver(db) },
    '@/lib/billing/requestUser': { resolveAuthUser: async () => user },
    stripe: { default: class { constructor() { Object.assign(this, stripe); } } },
  });
}
function checkoutRequest(body) {
  const req = new Request('https://attacker.example/api/stripe/checkout', { method: 'POST', body: JSON.stringify(body) });
  req.nextUrl = new URL('https://attacker.example/api/stripe/checkout');
  return req;
}
function fakeStripe() {
  const calls = [];
  return {
    calls,
    checkout: { sessions: {
      create: async (params, options) => { calls.push({ params, options }); return { id: `cs_test_${calls.length}`, url: `https://checkout.stripe.test/${calls.length}`, status: 'open' }; },
      retrieve: async (id) => ({ id, status: 'open', url: `https://checkout.stripe.test/again/${id}` }),
      expire: async () => ({}),
    } },
    subscriptions: { retrieve: async (id) => stripeSubscriptions.get(id) },
    billingPortal: { sessions: { create: async ({ customer, return_url }) => ({ url: `https://billing.stripe.test/${customer}?back=${encodeURIComponent(return_url)}` }) } },
  };
}

// The prices shown on the pricing page, in cents.
const SHOWN = { premium: { monthly: 499, yearly: 3900 }, pro: { monthly: 1399, yearly: 10900 } };

test('the pricing page shows the amounts this test expects', () => {
  const page = fs.readFileSync('src/app/pricing/page.tsx', 'utf8');
  assert.match(page, /useAnimatedPrice\(yearly \? 39 : 4\.99\)/);
  assert.match(page, /useAnimatedPrice\(yearly \? 109 : 13\.99\)/);
});

for (const plan of ['premium', 'pro']) {
  for (const billing of ['monthly', 'yearly']) {
    test(`checkout for ${plan}, ${billing}: Stripe is asked for the price shown, for this user, coming back to this site`, async () => {
      const userId = await makeUser(db);
      const user = { id: userId, email: `${userId}@test.local` };
      const stripe = fakeStripe();
      const { POST } = checkoutRoute(user, stripe);

      // The browser also sends a user id and an email: they are not used.
      const response = await POST(checkoutRequest({ plan, billing, userId: 'someone-else', email: 'victim@example.invalid' }));
      assert.equal(response.status, 200);
      assert.equal(response.body.url, 'https://checkout.stripe.test/1');
      assert.equal(stripe.calls.length, 1);
      const { params, options } = stripe.calls[0];

      assert.equal(params.mode, 'subscription');
      assert.equal(params.customer_email, user.email);
      assert.equal(params.line_items.length, 1);
      const item = params.line_items[0];
      assert.equal(item.quantity, 1);
      assert.equal(item.price_data.currency, 'usd');
      assert.equal(item.price_data.unit_amount, SHOWN[plan][billing]);
      assert.deepEqual(item.price_data.recurring, { interval: billing === 'yearly' ? 'year' : 'month' });
      // The webhook reads the buyer and the plan from here.
      assert.deepEqual(params.metadata, { userId, plan, billing });
      assert.deepEqual(params.subscription_data, { metadata: { userId, plan, billing } });
      // Back to the configured site, never to the address the request came in on.
      assert.equal(params.success_url, `${APP_URL}/pricing?success=true&session_id={CHECKOUT_SESSION_ID}`);
      assert.equal(params.cancel_url, `${APP_URL}/pricing?canceled=true`);

      const attempt = await one('SELECT attempt_id, plan, billing, expires_at, stripe_session_id, return_origin FROM public.billing_checkout_attempts WHERE user_id = $1', [userId]);
      assert.equal(options.idempotencyKey, `checkout:${attempt.attempt_id}`, 'a repeated request cannot create a second checkout');
      assert.equal(Number(params.expires_at), Number(attempt.expires_at));
      const inAnHour = Math.floor(Date.now() / 1000) + 3600;
      assert.ok(Math.abs(Number(attempt.expires_at) - inAnHour) < 60);
      assert.deepEqual([attempt.plan, attempt.billing, attempt.stripe_session_id, attempt.return_origin], [plan, billing, 'cs_test_1', APP_URL]);

      // Clicking again reopens the same checkout instead of making another.
      const again = await POST(checkoutRequest({ plan, billing }));
      assert.equal(again.body.url, 'https://checkout.stripe.test/again/cs_test_1');
      assert.equal(stripe.calls.length, 1);
    });
  }
}

test('checkout refuses anything but the two plans and two periods, and a signed-out request', async () => {
  const userId = await makeUser(db);
  const stripe = fakeStripe();
  const { POST } = checkoutRoute({ id: userId, email: 'a@test.local' }, stripe);
  for (const body of [{ plan: 'free', billing: 'monthly' }, { plan: 'pro', billing: 'weekly' }, { plan: 'vip', billing: 'yearly' }, {}]) {
    assert.equal((await POST(checkoutRequest(body))).status, 400, JSON.stringify(body));
  }
  const signedOut = checkoutRoute(null, stripe);
  assert.equal((await signedOut.POST(checkoutRequest({ plan: 'pro', billing: 'monthly' }))).status, 401);
  assert.equal(stripe.calls.length, 0);
  assert.equal((await one('SELECT count(*)::int AS n FROM public.billing_checkout_attempts WHERE user_id = $1', [userId])).n, 0);
});

test('a subscriber who asks for another plan is sent to the billing portal, not to a second checkout', async () => {
  // This is how it works today: nobody is charged twice. It also means a plan
  // cannot be changed from the pricing page yet (audit finding API-03).
  const webhook = webhookRoute();
  const userId = await makeUser(db);
  stripeSubscriptions.set('sub_has', stripeSubscription('sub_has', userId, 'premium', 'active', 'cus_has'));
  await webhook.POST(signed(checkoutCompleted('evt_has', userId, 'premium', 'sub_has', 'cus_has')));

  const stripe = fakeStripe();
  const { POST } = checkoutRoute({ id: userId, email: 'a@test.local' }, stripe);
  const response = await POST(checkoutRequest({ plan: 'pro', billing: 'yearly' }));
  assert.equal(response.status, 200);
  assert.equal(response.body.url, `https://billing.stripe.test/cus_has?back=${encodeURIComponent(`${APP_URL}/pricing`)}`);
  assert.equal(stripe.calls.length, 0, 'no second subscription is started');
});
