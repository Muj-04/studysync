// Checkout: changing plan or billing period after opening a checkout, and the
// Billing Portal route behind "Manage subscription".
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./load-source.cjs');

const NOW = () => Math.floor(Date.now() / 1000);

/** In-memory stand-ins for the two tables and the RPC prepareCheckout uses, and for Stripe. */
function world({ subscription = null, attempt = null, sessions = {} } = {}) {
  const state = { subscription, attempt, sessions, expired: [], reserved: [], portal: [] };
  const table = name => ({
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: name === 'subscriptions' ? state.subscription : state.attempt, error: null }) }) }),
    update: values => ({ eq: () => ({ eq: (_column, attemptId) => {
      if (state.attempt && state.attempt.attempt_id === attemptId) Object.assign(state.attempt, values);
      return Promise.resolve({ error: null });
    } }) }),
  });
  const admin = {
    from: table,
    // Same rule as reserve_checkout_attempt in the database.
    rpc: async (_name, args) => {
      const open = state.attempt && state.attempt.expires_at > NOW();
      if (open && (state.attempt.plan !== args.p_plan || state.attempt.billing !== args.p_billing)) {
        return { data: null, error: { message: 'An existing checkout is still open. Complete it or wait for it to expire before changing plans.' } };
      }
      if (!open) state.attempt = { attempt_id: `attempt-${state.reserved.length + 2}`, plan: args.p_plan, billing: args.p_billing, email: args.p_email, return_origin: args.p_origin, expires_at: NOW() + 3600, stripe_session_id: null };
      state.reserved.push(`${args.p_plan}/${args.p_billing}`);
      return { data: [state.attempt], error: null };
    },
  };
  const stripe = {
    checkout: { sessions: {
      retrieve: async id => ({ id, ...state.sessions[id] }),
      expire: async id => {
        if (state.sessions[id].status !== 'open') throw Error('Only Checkout Sessions with a status in ["open"] can be expired.');
        state.sessions[id].status = 'expired'; state.expired.push(id);
      },
    } },
    subscriptions: { retrieve: async () => ({ status: 'active', customer: 'cus_1' }) },
    billingPortal: { sessions: { create: async args => { state.portal.push(args); return { url: 'https://stripe.test/portal' }; } } },
  };
  return { state, admin, stripe };
}
const user = { id: 'user-1', email: 'student@example.test' };
const { prepareCheckout, CheckoutUnavailableError } = loadSource('src/lib/billing/checkout.ts');
const openAttempt = (overrides = {}) => ({ attempt_id: 'attempt-1', plan: 'premium', billing: 'monthly', email: user.email, return_origin: 'https://app.test', expires_at: NOW() + 3000, stripe_session_id: 'cs_old', ...overrides });

test('choosing another plan after going back closes the earlier checkout and opens a new one', async () => {
  const w = world({ attempt: openAttempt(), sessions: { cs_old: { status: 'open', url: 'https://stripe.test/old' } } });
  const prepared = await prepareCheckout(w.admin, w.stripe, user, 'pro', 'yearly', 'https://app.test');
  assert.deepEqual(w.state.expired, ['cs_old'], 'the earlier checkout can no longer be paid');
  assert.deepEqual(w.state.reserved, ['pro/yearly']);
  assert.equal(prepared.attempt.plan, 'pro'); assert.equal(prepared.attempt.stripe_session_id, null, 'the route creates the new Stripe session');
  assert.notEqual(prepared.attempt.attempt_id, 'attempt-1');
});

test('the same plan again resumes the open checkout instead of creating a second one', async () => {
  const w = world({ attempt: openAttempt(), sessions: { cs_old: { status: 'open', url: 'https://stripe.test/old' } } });
  assert.deepEqual(await prepareCheckout(w.admin, w.stripe, user, 'premium', 'monthly', 'https://app.test'), { url: 'https://stripe.test/old' });
  assert.deepEqual(w.state.expired, []);
});

test('an earlier checkout that was paid is never closed: the user goes to the portal', async () => {
  const w = world({ attempt: openAttempt(), sessions: { cs_old: { status: 'complete', subscription: 'sub_1' } } });
  assert.deepEqual(await prepareCheckout(w.admin, w.stripe, user, 'pro', 'monthly', 'https://app.test'), { url: 'https://stripe.test/portal' });
  assert.deepEqual(w.state.expired, []); assert.deepEqual(w.state.reserved, []);
});

test('a checkout paid in the same second is reported, not replaced', async () => {
  const w = world({ attempt: openAttempt(), sessions: { cs_old: { status: 'open' } } });
  w.stripe.checkout.sessions.expire = async () => { throw Error('Only Checkout Sessions with a status in ["open"] can be expired.'); };
  await assert.rejects(prepareCheckout(w.admin, w.stripe, user, 'pro', 'monthly', 'https://app.test'),
    error => error instanceof CheckoutUnavailableError && /If you just paid/.test(error.message));
  assert.deepEqual(w.state.reserved, [], 'no second payable checkout');
  assert.equal(w.state.attempt.plan, 'premium');
});

test('a reservation made moments ago without a Stripe session is left to the request that made it', async () => {
  const fresh = world({ attempt: openAttempt({ stripe_session_id: null, expires_at: NOW() + 3600 - 5 }) });
  await assert.rejects(prepareCheckout(fresh.admin, fresh.stripe, user, 'pro', 'monthly', 'https://app.test'),
    error => error instanceof CheckoutUnavailableError && /being prepared/.test(error.message));
  // The same reservation ten minutes later was abandoned (Stripe never answered): replace it.
  const stale = world({ attempt: openAttempt({ stripe_session_id: null, expires_at: NOW() + 3600 - 600 }) });
  assert.equal((await prepareCheckout(stale.admin, stale.stripe, user, 'pro', 'monthly', 'https://app.test')).attempt.plan, 'pro');
});

test('expected refusals reach the user as a message, not as "Internal server error"', async () => {
  // Two requests at once: the database refuses the second reservation.
  const w = world();
  w.admin.rpc = async () => ({ data: null, error: { message: 'An existing checkout is still open. Complete it or wait for it to expire before changing plans.' } });
  await assert.rejects(prepareCheckout(w.admin, w.stripe, user, 'pro', 'monthly', 'https://app.test'), CheckoutUnavailableError);
  // Anything else from the database is still an unexpected error.
  w.admin.rpc = async () => ({ data: null, error: { message: 'connection refused' } });
  await assert.rejects(prepareCheckout(w.admin, w.stripe, user, 'pro', 'monthly', 'https://app.test'),
    error => !(error instanceof CheckoutUnavailableError) && /connection refused/.test(error.message));
  const route = fs.readFileSync('src/app/api/stripe/checkout/route.ts', 'utf8');
  assert.match(route, /err instanceof CheckoutUnavailableError\) return NextResponse\.json\(\{ error: err\.message \}, \{ status: 409 \}\)/);
});

// ── /api/stripe/portal ─────────────────────────────────────────────────────
const json = (body, init) => ({ body, status: init?.status ?? 200 });
function portalRoute({ signedIn = true, customer = 'cus_1' } = {}) {
  const created = [];
  const admin = {
    auth: { getUser: async () => ({ data: { user: signedIn ? { id: 'user-1', email: 'student@example.test' } : null } }) },
    from: name => ({ select: () => ({ eq: (column, value) => ({ maybeSingle: async () => {
      assert.equal(name, 'subscriptions'); assert.equal(column, 'user_id'); assert.equal(value, 'user-1', 'looked up by the verified user only');
      return { data: customer ? { stripe_customer_id: customer } : null, error: null };
    } }) }) }),
  };
  class Stripe { constructor() { this.billingPortal = { sessions: { create: async args => { created.push(args); return { url: 'https://stripe.test/portal' }; } } }; } }
  const { POST } = loadSource('src/app/api/stripe/portal/route.ts', {
    'next/server': { NextResponse: { json } }, stripe: { __esModule: true, default: Stripe },
    '@supabase/supabase-js': { createClient: () => admin }, '@supabase/ssr': { createServerClient: () => admin },
    'next/headers': { cookies: async () => ({ getAll: () => [] }) },
  });
  const call = body => { const req = new Request('https://app.test/api/stripe/portal', { method: 'POST', headers: { authorization: 'Bearer token' }, body: JSON.stringify(body) }); req.nextUrl = new URL(req.url); return POST(req); };
  return { call, created };
}

test('the portal opens for the signed-in subscriber and returns to a fixed page', async () => {
  const prior = process.env.NEXT_PUBLIC_APP_URL; delete process.env.NEXT_PUBLIC_APP_URL;
  try {
    const route = portalRoute();
    assert.deepEqual((await route.call({ returnTo: 'settings' })).body, { url: 'https://stripe.test/portal' });
    // The return page is never taken from the request.
    await route.call({ returnTo: 'https://evil.example/steal' });
    await route.call({ returnTo: '__proto__', customer: 'cus_someone_else' });
    assert.deepEqual(route.created, [
      { customer: 'cus_1', return_url: 'https://app.test/settings' },
      { customer: 'cus_1', return_url: 'https://app.test/pricing' },
      { customer: 'cus_1', return_url: 'https://app.test/pricing' },
    ]);
  } finally { if (prior !== undefined) process.env.NEXT_PUBLIC_APP_URL = prior; }
});

test('the portal refuses visitors and accounts without a paid subscription', async () => {
  assert.equal((await portalRoute({ signedIn: false }).call({})).status, 401);
  const none = portalRoute({ customer: null });
  const response = await none.call({});
  assert.equal(response.status, 404); assert.match(response.body.error, /no paid subscription/);
  assert.deepEqual(none.created, []);
});

test('no page promises a free trial that checkout does not give', () => {
  const read = file => fs.readFileSync(file, 'utf8');
  for (const file of ['src/app/page.tsx', 'src/lib/i18n.ts', 'src/app/pricing/page.tsx']) assert.doesNotMatch(read(file), /free trial|تجربة مجانية/i, file);
  assert.doesNotMatch(read('src/app/api/stripe/checkout/route.ts'), /trial_period_days/, 'if a trial is added to checkout, the pages may say so again');
});
