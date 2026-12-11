// The plan shown in the header is shared, remembered per account on this
// device, and never guessed as "Free" before it is known.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');

function fixture({ user = { id: 'A' }, profile = { plan: 'premium', is_vip: true }, store = new Map() } = {}) {
  const state = { user, profile, fail: false, calls: 0 };
  global.localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const api = loadSource('src/lib/myPlan.ts', {
    react: { useEffect: () => {}, useSyncExternalStore: () => {} },
    '@/lib/supabase/client': { createClient: () => ({}) },
    '@/lib/supabase/signedInUser': { getSignedInUser: async () => { if (state.fail) throw Error('offline'); return { data: { user: state.user } }; } },
    '@/lib/supabase/profiles': { getMyPrivateProfile: async () => { state.calls++; return state.profile; } },
  });
  return { api, state, store };
}

test('first visit: nothing plan-specific until the server answers', async () => {
  const { api } = fixture();
  assert.equal(api.getMyPlanSnapshot().known, false, 'no Upgrade button and no badge yet');
  await api.loadMyPlan();
  const plan = api.getMyPlanSnapshot();
  assert.deepEqual([plan.known, plan.plan, plan.isVip, plan.ownerId], [true, 'premium', true, 'A']);
});

test('next visit shows the remembered plan right away, then re-checks', async () => {
  const store = new Map();
  await fixture({ store }).api.loadMyPlan();
  const next = fixture({ store, profile: { plan: 'free', is_vip: false } });
  const shown = next.api.getMyPlanSnapshot();
  assert.deepEqual([shown.known, shown.isVip], [true, true], 'VIP shown immediately on the next page load');
  await next.api.loadMyPlan();
  assert.deepEqual([next.api.getMyPlanSnapshot().plan, next.api.getMyPlanSnapshot().isVip], ['free', false], 'corrected when the plan changed');
});

test("another account's remembered plan is dropped before showing anything", async () => {
  const store = new Map();
  await fixture({ store }).api.loadMyPlan();
  const other = fixture({ store, user: { id: 'B' }, profile: null });
  await other.api.loadMyPlan();
  const plan = other.api.getMyPlanSnapshot();
  assert.equal(plan.known, false, 'B never sees A\'s VIP');
  assert.equal(plan.settled, true);
});

test('server unreachable: keeps what is shown and lets the server decide', async () => {
  const store = new Map();
  await fixture({ store }).api.loadMyPlan();
  const offline = fixture({ store }); offline.state.fail = true;
  await offline.api.loadMyPlan();
  assert.deepEqual([offline.api.getMyPlanSnapshot().known, offline.api.getMyPlanSnapshot().isVip], [true, true]);
  const fresh = fixture(); fresh.state.fail = true;
  await fresh.api.loadMyPlan();
  assert.deepEqual([fresh.api.getMyPlanSnapshot().known, fresh.api.getMyPlanSnapshot().settled], [false, true]);
});

test('sign-out forgets the plan; signed-out visitors get no plan', async () => {
  const { api, store } = fixture();
  await api.loadMyPlan();
  api.forgetMyPlan();
  assert.equal(api.getMyPlanSnapshot().known, false);
  assert.equal(store.size, 0);
  const visitor = fixture({ user: null });
  await visitor.api.loadMyPlan();
  assert.equal(visitor.api.getMyPlanSnapshot().known, false);
});

test('calls while a request is on its way share it', async () => {
  const { api, state } = fixture();
  await Promise.all([api.loadMyPlan(), api.loadMyPlan(), api.loadMyPlan()]);
  assert.equal(state.calls, 1);
});

test('a broken device copy is ignored', () => {
  const store = new Map([['studysync_my_plan_v1', '{"ownerId":"A","plan":"gold","isVip":"yes"}']]);
  assert.equal(fixture({ store }).api.getMyPlanSnapshot().known, false);
});
