// QA follow-ups #73, #80, #81: plan rules the pricing page promises, in the database.
const test = require('node:test');
const assert = require('node:assert/strict');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');

let db;
test.before(async () => { db = await migratedDb(); });
test.after(async () => { await db?.close(); });

const post = (tx, uid) => tx.query(`INSERT INTO public.community_posts (user_id, title, description) VALUES ($1, 'notes', 'd')`, [uid]);

test('Free accounts cannot post to the community; Premium, Pro and VIP can', async () => {
  const free = await makeUser(db);
  const err = await rejects(asUser(db, free, (tx) => post(tx, free)));
  assert.match(err.message, /Premium or Pro plan is required/);
  for (const opts of [{ plan: 'premium' }, { plan: 'pro' }, { plan: 'free', vip: true }]) {
    const uid = await makeUser(db, opts);
    await asUser(db, uid, (tx) => post(tx, uid));
  }
});

test('the server (service role) is not limited by the community rule', async () => {
  const free = await makeUser(db);
  await db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role: 'service_role' })]);
    await post(tx, free);
  });
});

async function befriend(a, b) {
  await db.query(`INSERT INTO public.friendships (requester_id, receiver_id, status) VALUES ($1, $2, 'accepted')`, [a, b]);
}
async function roomOf(host) {
  const { rows } = await db.query('SELECT gen_random_uuid() AS id');
  const id = rows[0].id;
  await asUser(db, host, async (tx) => {
    await tx.query(`INSERT INTO public.study_rooms (id, host_user_id, document_name, status, pdf_path) VALUES ($1, $2, 'r', 'active', $3)`, [id, host, `${host}/rooms/${id}/x.pdf`]);
    await tx.query('SELECT public.join_room_atomic($1)', [id]);
  });
  return id;
}

test('inviting a Free friend returns plan_required and sends no notification', async () => {
  const host = await makeUser(db, { plan: 'premium' });
  const freeFriend = await makeUser(db);
  const paidFriend = await makeUser(db, { plan: 'premium' });
  await befriend(host, freeFriend); await befriend(host, paidFriend);
  const room = await roomOf(host);
  const invite = (who) => asUser(db, host, async (tx) => (await tx.query('SELECT public.invite_to_room($1, $2) r', [room, who])).rows[0].r);
  assert.equal(await invite(freeFriend), 'plan_required');
  assert.equal((await db.query(`SELECT count(*)::int n FROM public.notifications WHERE user_id = $1 AND type = 'room_invite'`, [freeFriend])).rows[0].n, 0);
  assert.equal(await invite(paidFriend), 'invited');
});

test('email normalisation treats gmail dots and +tags as one inbox', async () => {
  const norm = async (e) => (await db.query('SELECT public.normalize_email_for_dedupe($1) n', [e])).rows[0].n;
  assert.equal(await norm('Na.Me+study1@Gmail.com'), 'name@gmail.com');
  assert.equal(await norm('name@googlemail.com'), 'name@gmail.com');
  assert.equal(await norm('a.b+x@uni.edu'), 'a.b@uni.edu');
});

async function userWithEmail(email, { ageHours = 48 } = {}) {
  const { rows } = await db.query('SELECT gen_random_uuid() AS id');
  const id = rows[0].id;
  await db.query(`INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())`, [id, email]);
  await db.query(`UPDATE public.profiles SET created_at = now() - make_interval(hours => $2), referral_code = upper(substr(replace($1::text, '-', ''), 1, 8)) WHERE id = $1`, [id, ageHours]);
  return { id, code: (await db.query('SELECT referral_code c FROM public.profiles WHERE id = $1', [id])).rows[0].c };
}
const redeem = async (uid, code) => (await db.query('SELECT public.redeem_referral($1, $2, NULL) r', [uid, code])).rows[0].r;

test('referral aliases of the referrer, or of an already-referred inbox, earn nothing', async () => {
  const referrer = await userWithEmail('student@gmail.com');
  const selfAlias = await userWithEmail('stu.dent+1@gmail.com', { ageHours: 0 });
  assert.equal(await redeem(selfAlias.id, referrer.code), 'no_referrer_or_self');
  const friend = await userWithEmail('friend@uni.edu', { ageHours: 0 });
  assert.equal(await redeem(friend.id, referrer.code), 'ok');
  const friendAlias = await userWithEmail('friend+2@uni.edu', { ageHours: 0 });
  assert.equal(await redeem(friendAlias.id, referrer.code), 'already_referred');
});
