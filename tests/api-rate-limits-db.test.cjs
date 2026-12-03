// OBS-02: shared rate limits in the database, server-only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');

let db;
test.before(async () => { db = await migratedDb(); });
test.after(async () => { await db?.close(); });

const hit = async (key, limit, win = 60) => (await db.query('SELECT public.hit_rate_limit($1, $2, $3) ok', [key, limit, win])).rows[0].ok;

test('counts per key and window, and refuses past the limit', async () => {
  for (let i = 0; i < 3; i++) assert.equal(await hit('ai:ip:1.2.3.4', 3), true);
  assert.equal(await hit('ai:ip:1.2.3.4', 3), false);
  assert.equal(await hit('ai:ip:5.6.7.8', 3), true, 'another key has its own count');
});

test('concurrent requests cannot exceed the limit', async () => {
  const results = await Promise.all(Array.from({ length: 25 }, () => hit('ai:user:race', 10)));
  assert.equal(results.filter(Boolean).length, 10);
});

test('clients cannot read, reset or call the limiter', async () => {
  const user = await makeUser(db);
  await rejects(asUser(db, user, (tx) => tx.query(`SELECT public.hit_rate_limit('x', 5, 60)`)));
  await rejects(asUser(db, user, (tx) => tx.query('DELETE FROM public.api_rate_limits')));
  await rejects(asUser(db, user, (tx) => tx.query('SELECT * FROM public.api_rate_limits')));
});

test('bad arguments are refused', async () => {
  await assert.rejects(hit('x', 0));
  await assert.rejects(hit('x'.repeat(201), 5));
});
