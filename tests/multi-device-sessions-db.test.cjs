// #85: paid accounts keep one active_sessions row per device.
const test = require('node:test');
const assert = require('node:assert/strict');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');

let db;
test.before(async () => { db = await migratedDb(); });
test.after(async () => { await db?.close(); });

test('a user can register several devices and revoke one of them', async () => {
  const uid = await makeUser(db, { plan: 'premium' });
  await asUser(db, uid, async (tx) => {
    for (const s of ['laptop', 'ipad', 'phone']) {
      await tx.query(`INSERT INTO public.active_sessions (user_id, session_id, last_seen) VALUES ($1, $2, now())
        ON CONFLICT (user_id, session_id) DO UPDATE SET last_seen = now(), revoked = false`, [uid, s]);
    }
    await tx.query(`UPDATE public.active_sessions SET revoked = true WHERE user_id = $1 AND session_id = 'laptop'`, [uid]);
    const { rows } = await tx.query('SELECT session_id, revoked FROM public.active_sessions WHERE user_id = $1 ORDER BY session_id', [uid]);
    assert.deepEqual(rows, [{ session_id: 'ipad', revoked: false }, { session_id: 'laptop', revoked: true }, { session_id: 'phone', revoked: false }]);
  });
});

test('the same device cannot have two rows', async () => {
  const uid = await makeUser(db, { plan: 'premium' });
  await db.query(`INSERT INTO public.active_sessions (user_id, session_id, last_seen) VALUES ($1, 'd', now())`, [uid]);
  await rejects(db.query(`INSERT INTO public.active_sessions (user_id, session_id, last_seen) VALUES ($1, 'd', now())`, [uid]));
});

test('users cannot see or revoke another user\'s devices', async () => {
  const a = await makeUser(db, { plan: 'premium' });
  const b = await makeUser(db, { plan: 'premium' });
  await db.query(`INSERT INTO public.active_sessions (user_id, session_id, last_seen) VALUES ($1, 'b-phone', now())`, [b]);
  await asUser(db, a, async (tx) => {
    assert.equal((await tx.query('SELECT count(*)::int n FROM public.active_sessions WHERE user_id = $1', [b])).rows[0].n, 0);
    const res = await tx.query(`UPDATE public.active_sessions SET revoked = true WHERE user_id = $1`, [b]);
    assert.equal(res.affectedRows ?? res.rowCount ?? 0, 0);
  });
  assert.equal((await db.query('SELECT revoked FROM public.active_sessions WHERE user_id = $1', [b])).rows[0].revoked, false);
});
