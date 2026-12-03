// AI-01: daily and monthly AI caps are enforced atomically in the database,
// with limits read from public.plan_limits (not passed in by the caller).
const test = require('node:test');
const assert = require('node:assert/strict');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');

let db;
test.before(async () => { db = await migratedDb(); });
test.after(async () => { await db?.close(); });

const MONTH = new Date().toISOString().slice(0, 7);
const reserve = async (user) => (await db.query('SELECT public.reserve_ai_request_v3($1, $2) r', [user, MONTH])).rows[0].r;

test('free plan: no AI at all, VIP on the free plan keeps AI', async () => {
  const user = await makeUser(db, { plan: 'free' });
  const r = await reserve(user);
  assert.equal(r.reservation, null, 'AI is a paid feature');
  const vip = await makeUser(db, { plan: 'free', vip: true });
  for (let i = 0; i < 60; i++) assert.ok((await reserve(vip)).reservation);
});

test('premium: 40 per day, then the daily cap answers', async () => {
  const user = await makeUser(db, { plan: 'premium' });
  const ids = [];
  for (let i = 0; i < 40; i++) {
    const r = await reserve(user);
    assert.ok(r.reservation, `request ${i + 1} reserved`);
    ids.push(r.reservation);
  }
  const next = await reserve(user);
  assert.equal(next.reservation, null);
  assert.equal(next.limit, 'daily');
  assert.equal(next.daily_limit, 40);
  // A refunded request (provider failure) gives the slot back.
  await db.query('SELECT public.refund_ai_request($1)', [ids[0]]);
  assert.ok((await reserve(user)).reservation);
  // Completed requests keep counting.
  await db.query('SELECT public.complete_ai_request($1)', [ids[1]]);
  assert.equal((await reserve(user)).limit, 'daily');
});

test('earlier days do not count toward today, but still count toward the month', async () => {
  const user = await makeUser(db, { plan: 'premium' });
  // Seven full days of 40 = 280, then 20 more today reaches the monthly 300.
  for (let day = 1; day <= 7; day++) {
    for (let i = 0; i < 40; i++) assert.ok((await reserve(user)).reservation, `day ${day}, request ${i + 1}`);
    await db.query(`UPDATE public.ai_request_reservations SET created_at = created_at - make_interval(days => $2), status = 'completed' WHERE user_id = $1 AND created_at > now() - interval '1 day'`, [user, day]);
  }
  for (let i = 0; i < 20; i++) assert.ok((await reserve(user)).reservation);
  const r = await reserve(user);
  assert.equal(r.limit, 'monthly', '300 this month is the monthly cap');
  assert.equal(r.monthly_limit, 300);
});

test('pro uses its own cap', async () => {
  const pro = await makeUser(db, { plan: 'pro' });
  for (let i = 0; i < 100; i++) assert.ok((await reserve(pro)).reservation);
  assert.equal((await reserve(pro)).limit, 'daily');
});

test('concurrent requests cannot exceed the daily cap', async () => {
  const user = await makeUser(db, { plan: 'premium' });
  const results = await Promise.all(Array.from({ length: 50 }, () => reserve(user)));
  assert.equal(results.filter((r) => r.reservation).length, 40);
});

test('only the service role can reserve', async () => {
  const user = await makeUser(db);
  const err = await rejects(asUser(db, user, (tx) => tx.query('SELECT public.reserve_ai_request_v3($1, $2)', [user, MONTH])));
  assert.match(err.message, /permission denied/);
});
