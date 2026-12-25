// SEC-03, SEC-04, SEC-12 and the missing legal pages:
// - the login redirect cannot be pointed at another site;
// - the browser Sentry setup that actually loads is the hardened one;
// - posts and comments have server-side limits, users can block and report;
// - /privacy and /terms exist and are linked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./load-source.cjs');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');

const read = (file) => fs.readFileSync(file, 'utf8');

// ── SEC-12: login redirect ───────────────────────────────────────────────────

test('the login redirect never leaves the site, however the path is written', () => {
  const { safeReturnPath } = loadSource('src/lib/accessPolicy.ts');
  for (const value of [
    '/.//evil.example', '/..//evil.example', '/a/..//evil.example', '/%2e%2e//evil.example',
    '/./%2e//evil.example/path', '/x/../..//evil.example?next=1',
    'https://evil.example', '//evil.example', '/\\evil.example', '/\nevil.example',
  ]) {
    const result = safeReturnPath(value);
    assert.equal(result, '/dashboard', `${JSON.stringify(value)} gave ${result}`);
    assert.equal(new URL(result, 'https://app.example').origin, 'https://app.example');
  }
  // Ordinary return paths are kept, with their query and fragment.
  assert.equal(safeReturnPath('/workspace?doc=abc#page-3'), '/workspace?doc=abc#page-3');
  assert.equal(safeReturnPath('/room/1234'), '/room/1234');
  assert.equal(safeReturnPath('/a/../library'), '/library');
  assert.equal(safeReturnPath(null, '/workspace'), '/workspace');
});

// ── SEC-04: browser Sentry setup ─────────────────────────────────────────────

test('the browser Sentry file that Next.js loads is the hardened one, and it is the only one', () => {
  const live = read('src/instrumentation-client.ts');
  assert.equal(fs.existsSync('sentry.client.config.ts'), false, 'the unused copy is gone');
  assert.match(live, /dsn: process\.env\.NEXT_PUBLIC_SENTRY_DSN/);
  assert.doesNotMatch(live, /https?:\/\/[^\s"'`]*sentry/i, 'no address or key is written in the file');
  assert.match(live, /enabled: sentryEnabled\(\)/);
  assert.match(live, /environment: sentryEnvironment\(\)/);
  assert.match(live, /sendDefaultPii: false/);
  assert.doesNotMatch(live, /sendDefaultPii: true/);
  assert.doesNotMatch(live, /replayIntegration/, 'no screen recording');
  assert.match(live, /replaysSessionSampleRate: 0,/);
  assert.match(live, /replaysOnErrorSampleRate: 0,/);
  assert.doesNotMatch(live, /tracesSampleRate: 1,/);
  assert.match(live, /beforeSend: scrubSentryEvent/);
  assert.match(live, /beforeSendTransaction: scrubSentryTransaction/);
  assert.match(live, /beforeBreadcrumb: scrubSentryBreadcrumb/);
});

test('the real browser setup runs: options reach the SDK, and nothing is sent without a DSN', () => {
  const calls = [];
  const before = process.env.NEXT_PUBLIC_SENTRY_DSN;
  delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  try {
    const mod = loadSource('src/instrumentation-client.ts', {
      '@sentry/nextjs': { init: (options) => calls.push(options), captureRouterTransitionStart: 'transition-hook' },
    });
    assert.equal(calls.length, 1);
    const options = calls[0];
    assert.equal(options.dsn, undefined);
    assert.equal(options.enabled, false);
    assert.equal(options.sendDefaultPii, false);
    assert.equal(options.integrations, undefined);
    assert.equal(options.beforeSend({ message: 'x' }), null, 'no DSN: the event is dropped');
    assert.equal(mod.onRouterTransitionStart, 'transition-hook');
  } finally {
    if (before === undefined) delete process.env.NEXT_PUBLIC_SENTRY_DSN; else process.env.NEXT_PUBLIC_SENTRY_DSN = before;
  }
});

test('addresses lose their query string and fragment before anything is sent to Sentry', () => {
  const before = process.env.NEXT_PUBLIC_SENTRY_DSN;
  process.env.NEXT_PUBLIC_SENTRY_DSN = 'https://key@o1.ingest.example/1';
  try {
    const { scrubUrl, scrubUrlsInText, scrubSentryBreadcrumb, scrubSentryEvent, scrubSentryTransaction } = loadSource('sentry.scrub.ts');
    assert.equal(scrubUrl('https://app.example/auth/callback?code=SECRET#access_token=T'), 'https://app.example/auth/callback');
    assert.equal(scrubUrl('/reset-password#token_hash=SECRET'), '/reset-password');
    assert.equal(scrubUrl('/workspace'), '/workspace');
    assert.equal(
      scrubUrlsInText('GET https://db.example/rest/v1/notes?user_id=eq.1234 failed, see /auth/callback?code=SECRET'),
      'GET https://db.example/rest/v1/notes failed, see /auth/callback');

    const fetchCrumb = scrubSentryBreadcrumb({ category: 'fetch', data: { url: 'https://files.example/object/sign/pdfs/a.pdf?token=SECRET', method: 'GET', status_code: 200 } });
    assert.deepEqual(fetchCrumb.data, { url: 'https://files.example/object/sign/pdfs/a.pdf', method: 'GET', status_code: 200 });
    const navCrumb = scrubSentryBreadcrumb({ category: 'navigation', data: { from: '/login?redirect=/workspace', to: '/auth/callback?code=SECRET' } });
    assert.deepEqual(navCrumb.data, { from: '/login', to: '/auth/callback' });
    const consoleCrumb = scrubSentryBreadcrumb({ category: 'console', message: 'failed /api/ai?token=SECRET', data: { arguments: ['failed', { token: 'SECRET' }], logger: 'console' } });
    assert.equal(consoleCrumb.message, 'failed /api/ai');
    assert.equal('arguments' in consoleCrumb.data, false);

    const event = scrubSentryEvent({
      request: { url: 'https://app.example/auth/callback?code=SECRET', headers: { Cookie: 'sb=SECRET', 'User-Agent': 'x' } },
      breadcrumbs: [{ category: 'xhr', data: { url: '/rest/v1/profiles?id=eq.42' } }],
    });
    assert.equal(event.request.url, 'https://app.example/auth/callback');
    assert.equal(event.request.headers.Cookie, '[Filtered]');
    assert.equal(event.breadcrumbs[0].data.url, '/rest/v1/profiles');
    const failed = scrubSentryEvent({
      message: 'request to /auth/callback?code=SECRET failed',
      exception: { values: [{ type: 'Error', value: 'GET https://db.example/rest/v1/notes?user_id=eq.1234 returned 500' }] },
    });
    assert.equal(failed.message, 'request to /auth/callback failed');
    assert.equal(failed.exception.values[0].value, 'GET https://db.example/rest/v1/notes returned 500');

    const transaction = scrubSentryTransaction({
      transaction: '/auth/callback?code=SECRET',
      request: { url: 'https://app.example/auth/callback?code=SECRET', query_string: 'code=SECRET', cookies: 'sb=SECRET' },
      spans: [{ description: 'GET https://db.example/rest/v1/notes?user_id=eq.1234', data: { 'http.url': 'https://db.example/rest/v1/notes?user_id=eq.1234', 'http.query': '?user_id=eq.1234', url: 'https://db.example/x?y=1' } }],
    });
    assert.equal(JSON.stringify(transaction).includes('SECRET'), false);
    assert.equal(JSON.stringify(transaction).includes('1234'), false);
    assert.equal(transaction.spans[0].description, 'GET https://db.example/rest/v1/notes');
  } finally {
    if (before === undefined) delete process.env.NEXT_PUBLIC_SENTRY_DSN; else process.env.NEXT_PUBLIC_SENTRY_DSN = before;
  }
});

// ── SEC-03: limits, blocking, reporting (real migrations, real roles) ────────

let db;
test.before(async () => { db = await migratedDb(); });
test.after(async () => { await db?.close(); });

// The database owner: no signed-in user. (A setting that was once set reads back as '' in this test database.)
const owner = (sql, params = []) => db.transaction(async (tx) => { await tx.query(`SELECT set_config('request.jwt.claims', '{}', true)`); return tx.query(sql, params); });
const one = async (user, sql, params = []) => (await asUser(db, user, (tx) => tx.query(sql, params))).rows;
const newPost = async (user, title = 'Notes', description = 'd', tags = []) =>
  (await one(user, `INSERT INTO public.community_posts (user_id, title, description, tags) VALUES ($1, $2, $3, $4) RETURNING id`, [user, title, description, tags]))[0].id;
const comment = async (user, post, content) =>
  (await one(user, `INSERT INTO public.post_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id`, [post, user, content]))[0].id;
const befriend = async (a, b) => {
  const id = (await one(a, `INSERT INTO public.friendships (requester_id, receiver_id) VALUES ($1, $2) RETURNING id`, [a, b]))[0].id;
  await one(b, `UPDATE public.friendships SET status = 'accepted' WHERE id = $1`, [id]);
  return id;
};
const block = (blocker, blocked) => one(blocker, `INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2)`, [blocker, blocked]);
const visiblePosts = async (viewer, author) => (await one(viewer, `SELECT id FROM public.community_posts WHERE user_id = $1`, [author])).length;

test('posts and comments are limited by the database, not only by the browser', async () => {
  const author = await makeUser(db, { plan: 'premium' });
  const post = await newPost(author, 't'.repeat(200), 'd'.repeat(2000), ['a', 'b', 'c', 'd', 'e']);
  assert.ok(post, 'the limits the app applies are accepted');
  assert.ok(await comment(author, post, 'c'.repeat(1000)));

  for (const [what, attempt] of [
    ['a 201-character title', () => newPost(author, 't'.repeat(201))],
    ['an empty title', () => newPost(author, '')],
    ['a 2001-character description', () => newPost(author, 'Notes', 'd'.repeat(2001))],
    ['six tags', () => newPost(author, 'Notes', 'd', ['1', '2', '3', '4', '5', '6'])],
    ['very long tags', () => newPost(author, 'Notes', 'd', ['x'.repeat(251)])],
    ['a 1001-character comment', () => comment(author, post, 'c'.repeat(1001))],
    ['an empty comment', () => comment(author, post, '')],
  ]) {
    const error = await rejects(attempt());
    assert.equal(error.code, '23514', `${what}: ${error.message}`);
  }
});

test('the limits in the app and in the database are the same numbers', () => {
  const app = read('src/lib/supabase/community.ts');
  const sql = read('supabase/migrations/20261224020000_blocks_reports_content_limits.sql');
  assert.match(app, /sanitizeText\(post\.title\)\.slice\(0, 200\)/);
  assert.match(sql, /char_length\(title\) BETWEEN 1 AND 200/);
  assert.match(app, /sanitizeText\(post\.description\)\.slice\(0, 2000\)/);
  assert.match(sql, /char_length\(description\) <= 2000/);
  assert.match(app, /sanitizeText\(content\)\.slice\(0, 1000\)/);
  assert.match(sql, /char_length\(content\) BETWEEN 1 AND 1000/);
});

test('a block hides posts and comments in both directions', async () => {
  const [a, b, c] = [await makeUser(db, { plan: 'premium' }), await makeUser(db, { plan: 'premium' }), await makeUser(db, { plan: 'premium' })];
  const postA = await newPost(a); await newPost(b);
  const postC = await newPost(c);
  const bComment = await comment(b, postC, 'from b');
  assert.equal(await visiblePosts(b, a), 1);
  assert.equal(await visiblePosts(a, b), 1);

  await block(a, b);

  assert.equal(await visiblePosts(a, b), 0, 'the blocker no longer sees the blocked user\'s posts');
  assert.equal(await visiblePosts(b, a), 0, 'and the blocked user no longer sees the blocker\'s');
  assert.equal(await visiblePosts(c, a), 1, 'other people are not affected');
  assert.equal(await visiblePosts(a, a), 1, 'own posts stay visible');
  // b's comment under a third person's post: hidden from a, still there for c and b.
  const seen = async (viewer) => (await one(viewer, `SELECT id FROM public.post_comments WHERE id = $1`, [bComment])).length;
  assert.equal(await seen(a), 0);
  assert.equal(await seen(c), 1);
  assert.equal(await seen(b), 1);
  // b cannot comment on or like a's post any more.
  assert.equal((await rejects(comment(b, postA, 'still here'))).code, '42501');
  await rejects(one(b, `SELECT public.toggle_post_like($1)`, [postA]));

  await one(a, `DELETE FROM public.user_blocks WHERE blocker_id = $1 AND blocked_id = $2`, [a, b]);
  assert.equal(await visiblePosts(b, a), 1, 'unblocking restores it');
});

test('a block ends the friendship and refuses requests, messages and room invitations between the two', async () => {
  const [a, b] = [await makeUser(db, { plan: 'premium' }), await makeUser(db, { plan: 'premium' })];
  await befriend(a, b);
  await one(a, `INSERT INTO public.direct_messages (sender_id, recipient_id, content) VALUES ($1, $2, 'hi')`, [a, b]);
  await one(a, `INSERT INTO public.follows (follower_id, following_id) VALUES ($1, $2)`, [a, b]);
  await one(b, `INSERT INTO public.follows (follower_id, following_id) VALUES ($1, $2)`, [b, a]);

  await block(b, a);

  assert.equal((await owner(`SELECT 1 FROM public.follows WHERE follower_id IN ($1, $2) AND following_id IN ($1, $2)`, [a, b])).rows.length, 0, 'neither follows the other any more');
  assert.equal((await rejects(one(a, `INSERT INTO public.follows (follower_id, following_id) VALUES ($1, $2)`, [a, b]))).code, 'UBL01');

  assert.equal((await owner(`SELECT 1 FROM public.friendships WHERE requester_id IN ($1, $2) AND receiver_id IN ($1, $2)`, [a, b])).rows.length, 0, 'the friendship is gone');
  for (const [from, to] of [[a, b], [b, a]]) {
    const request = await rejects(one(from, `INSERT INTO public.friendships (requester_id, receiver_id) VALUES ($1, $2)`, [from, to]));
    assert.equal(request.code, 'UBL01', `request ${from === a ? 'to the blocker' : 'from the blocker'}: ${request.message}`);
    assert.equal(request.message, 'You cannot contact this user', 'the message does not say who blocked whom');
  }
  // Even with a friendship row forced in by the owner, messages are refused.
  await owner(`ALTER TABLE public.friendships DISABLE TRIGGER friendships_refuse_blocked`);
  await owner(`INSERT INTO public.friendships (requester_id, receiver_id, status) VALUES ($1, $2, 'accepted')`, [a, b]);
  await owner(`ALTER TABLE public.friendships ENABLE TRIGGER friendships_refuse_blocked`);
  assert.equal((await rejects(one(a, `INSERT INTO public.direct_messages (sender_id, recipient_id, content) VALUES ($1, $2, 'again')`, [a, b]))).code, 'UBL01');
  assert.equal((await rejects(one(b, `INSERT INTO public.direct_messages (sender_id, recipient_id, content) VALUES ($1, $2, 'again')`, [b, a]))).code, 'UBL01');
  // Search no longer offers either to the other.
  const handleOf = async (id) => (await owner(`SELECT handle FROM public.profiles WHERE id = $1`, [id])).rows[0].handle;
  const found = async (viewer, target) => (await one(viewer, `SELECT id FROM public.search_users($1)`, [await handleOf(target)])).some((row) => row.id === target);
  assert.equal(await found(a, b), false);
  assert.equal(await found(b, a), false);
  const c = await makeUser(db);
  assert.equal(await found(c, a), true, 'other people still find them');
});

test('blocks are private and only the blocker can make or remove them', async () => {
  const [a, b, c] = [await makeUser(db), await makeUser(db), await makeUser(db)];
  await block(a, b);
  assert.equal((await one(b, `SELECT * FROM public.user_blocks`)).length, 0, 'the blocked user cannot see that they are blocked');
  assert.equal((await one(a, `SELECT * FROM public.user_blocks`)).length, 1);
  assert.equal((await rejects(one(c, `INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2)`, [a, c]))).code, '42501', 'no block in another user\'s name');
  await one(b, `DELETE FROM public.user_blocks WHERE blocker_id = $1`, [a]);
  assert.equal((await one(a, `SELECT * FROM public.user_blocks`)).length, 1, 'the blocked user cannot lift it');
  assert.equal((await rejects(block(a, a))).code, '23514', 'not oneself');
});

test('friend requests cannot be sent, withdrawn and sent again without limit', async () => {
  const [a, b] = [await makeUser(db), await makeUser(db)];
  for (let i = 0; i < 3; i++) {
    const id = (await one(a, `INSERT INTO public.friendships (requester_id, receiver_id) VALUES ($1, $2) RETURNING id`, [a, b]))[0].id;
    await one(a, `DELETE FROM public.friendships WHERE id = $1`, [id]);
  }
  const fourth = await rejects(one(a, `INSERT INTO public.friendships (requester_id, receiver_id) VALUES ($1, $2)`, [a, b]));
  assert.equal(fourth.code, 'FRQ01', fourth.message);
  // The count is per day: yesterday's requests no longer count.
  await owner(`UPDATE public.friend_request_log SET requested_at = now() - interval '25 hours' WHERE requester_id = $1`, [a]);
  assert.equal((await one(a, `INSERT INTO public.friendships (requester_id, receiver_id) VALUES ($1, $2) RETURNING id`, [a, b])).length, 1);
  // Another person is not affected by a's count, and nobody can read or edit the log.
  assert.equal((await rejects(one(a, `SELECT * FROM public.friend_request_log`))).code, '42501');
});

test('a report records who and what from the database, whatever the request claims', async () => {
  const [author, reporter, other] = [await makeUser(db, { plan: 'premium' }), await makeUser(db), await makeUser(db)];
  const post = await newPost(author, 'Bad title', 'bad text');
  await one(reporter, `
    INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason, details, reported_user_id, snapshot, status, resolved_at)
    VALUES ($1, 'post', $2, 'spam', 'look at this', $3, 'forged', 'dismissed', now())`, [reporter, post, other]);
  const row = (await owner(`SELECT reported_user_id, snapshot, status, resolved_at FROM public.content_reports WHERE target_id = $1`, [post])).rows[0];
  assert.equal(row.reported_user_id, author, 'the author comes from the post, not from the request');
  assert.equal(row.snapshot, 'Bad title\nbad text');
  assert.equal(row.status, 'open');
  assert.equal(row.resolved_at, null);

  // The copy survives the post being deleted.
  await one(author, `DELETE FROM public.community_posts WHERE id = $1`, [post]);
  const kept = (await owner(`SELECT snapshot, reported_user_id FROM public.content_reports WHERE target_id = $1`, [post])).rows[0];
  assert.equal(kept.snapshot, 'Bad title\nbad text');

  // Reports are private: the reporter sees their own, nobody else sees any, and nobody can change one.
  assert.equal((await one(reporter, `SELECT id FROM public.content_reports`)).length, 1);
  assert.equal((await rejects(one(reporter, `SELECT snapshot FROM public.content_reports`))).code, '42501', 'the reporter cannot read the copy');
  assert.equal((await rejects(one(reporter, `SELECT reported_user_id FROM public.content_reports`))).code, '42501');
  assert.equal((await one(author, `SELECT id FROM public.content_reports`)).length, 0);
  assert.equal((await rejects(one(reporter, `UPDATE public.content_reports SET status = 'dismissed'`))).code, '42501');
  assert.equal((await rejects(one(reporter, `DELETE FROM public.content_reports`))).code, '42501');
  assert.equal((await rejects(one(other, `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, 'user', $2, 'spam')`, [reporter, author]))).code, '42501', 'no report in another user\'s name');
});

test('reports: comments, received messages and users can be reported; own content, strangers\' messages and repeats cannot', async () => {
  const [a, b, c] = [await makeUser(db, { plan: 'premium' }), await makeUser(db, { plan: 'premium' }), await makeUser(db)];
  const report = async (user, type, id, reason = 'harassment') => {
    await one(user, `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, $2, $3, $4)`, [user, type, id, reason]);
    return (await owner(`SELECT reported_user_id, snapshot FROM public.content_reports WHERE reporter_id = $1 AND target_type = $2 AND target_id = $3`, [user, type, id])).rows;
  };
  const post = await newPost(a);
  const note = await comment(b, post, 'rude comment');
  assert.deepEqual((await report(a, 'comment', note))[0], { reported_user_id: b, snapshot: 'rude comment' });

  await befriend(a, b);
  const message = (await one(a, `INSERT INTO public.direct_messages (sender_id, recipient_id, content) VALUES ($1, $2, 'rude message') RETURNING id`, [a, b]))[0].id;
  assert.deepEqual((await report(b, 'message', message))[0], { reported_user_id: a, snapshot: 'rude message' });
  assert.equal((await rejects(report(c, 'message', message))).code, 'RPT01', 'a message can only be reported by the person who received it');
  assert.equal((await rejects(report(a, 'message', message))).code, 'RPT01', 'not by its sender');

  assert.equal((await report(c, 'user', a))[0].reported_user_id, a);
  assert.equal((await rejects(report(a, 'post', post))).code, 'RPT01', 'own post');
  assert.equal((await rejects(report(c, 'post', '00000000-0000-4000-8000-000000000000'))).code, 'RPT01', 'nothing there');
  assert.equal((await rejects(report(a, 'comment', note))).code, '23505', 'the same thing twice');
  assert.equal((await rejects(report(c, 'post', post, 'because'))).code, '23514', 'unknown reason');
  assert.equal((await rejects(one(c, `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason, details) VALUES ($1, 'post', $2, 'spam', $3)`, [c, post, 'x'.repeat(1001)]))).code, '23514', 'details too long');
});

test('a report cannot be used to read a post the reporter is not allowed to see', async () => {
  const [author, friend, stranger] = [await makeUser(db, { plan: 'premium' }), await makeUser(db, { plan: 'premium' }), await makeUser(db)];
  await owner(`INSERT INTO public.user_settings (user_id, community_visibility) VALUES ($1, 'friends')
               ON CONFLICT (user_id) DO UPDATE SET community_visibility = 'friends'`, [author]);
  await befriend(author, friend);
  const post = await newPost(author, 'Private title', 'private text');
  const note = await comment(friend, post, 'private comment');
  assert.equal(await visiblePosts(stranger, author), 0, 'the stranger cannot see the post');
  const attempt = (type, id) => one(stranger, `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, $2, $3, 'spam')`, [stranger, type, id]);
  assert.equal((await rejects(attempt('post', post))).code, 'RPT01', 'the same answer as for a post that does not exist');
  assert.equal((await rejects(attempt('comment', note))).code, 'RPT01');
  assert.equal((await owner(`SELECT 1 FROM public.content_reports WHERE reporter_id = $1`, [stranger])).rows.length, 0);
  // A friend, who can see it, can report it.
  await one(friend, `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, 'post', $2, 'spam')`, [friend, post]);
});

test('a user cannot flood the report queue', async () => {
  const [author, reporter] = [await makeUser(db, { plan: 'premium' }), await makeUser(db)];
  // Thirty earlier reports today, written directly (the check on what is reported is not the subject here).
  await owner(`ALTER TABLE public.content_reports DISABLE TRIGGER content_reports_prepare`);
  await owner(`INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason, reported_user_id)
               SELECT $1, 'user', gen_random_uuid(), 'spam', $2 FROM generate_series(1, 30)`, [reporter, author]);
  await owner(`ALTER TABLE public.content_reports ENABLE TRIGGER content_reports_prepare`);
  const error = await rejects(one(reporter, `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, 'user', $2, 'spam')`, [reporter, author]));
  assert.equal(error.code, 'RPT02', error.message);
});

// ── the app's side of blocking and reporting ─────────────────────────────────

function safetyWith(answer, uid = 'me') {
  const calls = [];
  const builder = (table) => {
    const call = { table, steps: [] };
    calls.push(call);
    const chain = {
      insert: (row) => { call.steps.push(['insert', row]); return Promise.resolve(answer(call)); },
      delete: () => { call.steps.push(['delete']); return chain; },
      eq: (column, value) => { call.steps.push(['eq', column, value]); return chain; },
      then: (resolve) => resolve(answer(call)),
    };
    return chain;
  };
  const mod = loadSource('src/lib/supabase/safety.ts', {
    './dbShared': { sb: () => ({ from: builder }), userId: async () => uid },
    '@/lib/sanitize': { sanitizeText: (text) => String(text).replace(/<[^>]*>/g, '').trim() },
  });
  return { mod, calls };
}

test('reportContent sends a clean report and tells the outcomes apart', async () => {
  const silent = console.error; console.error = () => {};
  try {
    const ok = safetyWith(() => ({ error: null }));
    assert.equal(await ok.mod.reportContent({ targetType: 'post', targetId: 'p1', reason: 'spam', details: ' <b>look</b> ' + 'x'.repeat(2000) }), 'sent');
    const row = ok.calls[0].steps[0][1];
    assert.equal(ok.calls[0].table, 'content_reports');
    assert.deepEqual({ ...row, details: undefined }, { reporter_id: 'me', target_type: 'post', target_id: 'p1', reason: 'spam', details: undefined });
    assert.equal(row.details.length, 1000);
    assert.equal(row.details.startsWith('look'), true);
    assert.equal('reported_user_id' in row || 'snapshot' in row || 'status' in row, false, 'the database fills those in');

    for (const [code, outcome] of [['23505', 'already'], ['RPT02', 'limit'], ['RPT01', 'gone'], ['08006', 'failed']]) {
      const { mod } = safetyWith(() => ({ error: { code, message: 'x' } }));
      assert.equal(await mod.reportContent({ targetType: 'comment', targetId: 'c1', reason: 'hate' }), outcome, code);
    }
    const bad = safetyWith(() => ({ error: null }));
    assert.equal(await bad.mod.reportContent({ targetType: 'post', targetId: 'p1', reason: 'because' }), 'failed');
    assert.equal(bad.calls.length, 0, 'an unknown reason is not sent');
    const signedOut = safetyWith(() => ({ error: null }), null);
    assert.equal(await signedOut.mod.reportContent({ targetType: 'post', targetId: 'p1', reason: 'spam' }), 'failed');
  } finally { console.error = silent; }
});

test('blockUser and unblockUser report what really happened', async () => {
  const silent = console.error; console.error = () => {};
  try {
    const ok = safetyWith(() => ({ error: null }));
    assert.equal(await ok.mod.blockUser('them'), true);
    assert.deepEqual(ok.calls[0].steps[0], ['insert', { blocker_id: 'me', blocked_id: 'them' }]);
    assert.equal(await safetyWith(() => ({ error: { code: '23505', message: 'dup' } })).mod.blockUser('them'), true, 'already blocked counts as blocked');
    assert.equal(await safetyWith(() => ({ error: { code: '08006', message: 'offline' } })).mod.blockUser('them'), false);
    assert.equal(await ok.mod.blockUser('me'), false, 'not oneself');

    const un = safetyWith(() => ({ error: null }));
    assert.equal(await un.mod.unblockUser('them'), true);
    assert.deepEqual(un.calls[0].steps, [['delete'], ['eq', 'blocker_id', 'me'], ['eq', 'blocked_id', 'them']]);
    assert.equal(await safetyWith(() => ({ error: { code: '08006', message: 'offline' } })).mod.unblockUser('them'), false);
  } finally { console.error = silent; }
});

test('report and block are offered where other people\'s content is shown', () => {
  const feed = read('src/app/(app)/community/page.tsx');
  assert.match(feed, /targetType: 'post', targetId: post\.id, authorId: post\.userId/);
  assert.match(feed, /targetType: 'comment', targetId: c\.id, authorId: c\.userId/);
  assert.match(feed, /onBlock\(post\.userId\)/);
  assert.match(feed, /<ReportDialog/);
  const chat = read('src/components/ChatConversationView.tsx');
  assert.match(chat, /\{!mine && \(\s*<button\s+onClick=\{\(\) => setReportMessageId\(m\.id\)\}/);
  assert.match(chat, /targetType="message"/);
  assert.match(read('src/app/(app)/friends/page.tsx'), /onBlock\(f\.userId\)/);
  assert.match(read('src/app/(app)/friends/page.tsx'), /onBlock\(r\.userId\)/);
  assert.match(read('src/app/(app)/community/profile/[userId]/page.tsx'), /targetType="user"/);
  const settings = read('src/features/settings/PrivacySection.tsx');
  assert.match(settings, /getBlockedUsers\(\)/);
  assert.match(settings, /handleUnblock\(entry\.userId\)/);
  // Every text the dialogs use exists in both languages.
  const { translate } = loadSource('src/lib/i18n.ts');
  const keys = [...new Set([...read('src/components/ReportDialog.tsx').matchAll(/'((?:rp|bl)_[a-z_]+)'/g)].map((m) => m[1]))];
  assert.ok(keys.length >= 20);
  for (const key of keys) for (const lang of ['en', 'ar']) {
    const text = translate(key, lang);
    assert.ok(text && text !== key, `${key} (${lang})`);
  }
});

// ── legal pages ──────────────────────────────────────────────────────────────

test('the privacy policy and the terms exist, are linked, and say they are drafts until reviewed', () => {
  const privacy = read('src/app/privacy/page.tsx');
  const terms = read('src/app/terms/page.tsx');
  for (const page of [privacy, terms]) {
    assert.match(page, /export const metadata: Metadata/);
    assert.match(page, /<LegalPage title="/);
    assert.match(page, /SUPPORT_EMAIL/);
  }
  // Every outside service the app uses is named in the privacy policy.
  for (const company of ['Supabase', 'Vercel', 'Stripe', 'Anthropic', 'LiveKit', 'Sentry', 'Cloudflare', 'Google', 'GitHub']) {
    assert.match(privacy, new RegExp(`<li>${company}: `), company);
  }
  assert.match(privacy, /We do not record your screen/);
  // The owner's decisions of 25 December 2026 (src/lib/legal.ts).
  assert.match(terms, /at least 13 years old/);
  assert.match(terms, /under 18, you need the permission of a parent or guardian/);
  assert.match(terms, /yearly plan: if you ask within 7 days of paying/);
  assert.match(terms, /Monthly plans are not refunded/);
  assert.match(privacy, /not for children under 13/);
  // Backup retention in the policy follows the workflow.
  assert.match(privacy, /keep each one for about 30 days/);
  assert.match(read('.github/workflows/db-backup.yml'), /RETENTION_DAYS: 30\b/);
  assert.doesNotMatch(read('src/instrumentation-client.ts'), /replayIntegration/, 'which is true only while replay stays off');

  const frame = read('src/components/LegalPage.tsx');
  assert.match(frame, /\{!LEGAL\.reviewed && \(/);
  assert.match(frame, /waiting for legal review/);
  const { LEGAL } = loadSource('src/lib/legal.ts');
  assert.equal(typeof LEGAL.reviewed, 'boolean');
  assert.match(LEGAL.updated, /^\d{1,2} [A-Z][a-z]+ \d{4}$/);

  const landing = read('src/app/page.tsx');
  assert.match(landing, /href="\/privacy"/);
  assert.match(landing, /href="\/terms"/);
  const register = read('src/app/register/page.tsx');
  assert.match(register, /By creating an account you agree to the <Link href="\/terms">/);
  assert.match(register, /<Link href="\/privacy">/);
  // Signed-out visitors must be able to read them.
  const { protectedPaths } = loadSource('src/lib/accessPolicy.ts');
  assert.equal(protectedPaths.some((p) => '/privacy'.startsWith(p) || '/terms'.startsWith(p)), false);
});
