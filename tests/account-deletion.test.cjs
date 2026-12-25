// Account deletion, executed against the real schema (all migrations).
//
// An account is filled with every kind of data the app stores, then deleted the
// way the server does it (the service role calling delete_user_account). After
// that the whole database is searched for the user's id: every column of every
// table, not a list written by hand, so a table added later is covered too.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');
const { supabaseOver } = require('./helpers/pg-supabase.cjs');
const { loadSource } = require('./load-source.cjs');

const SCHEMAS = ['public', 'recording_private', 'auth', 'storage'];
// Something the user typed, to see whether their own words outlive the account.
const RECORDING_TITLE = 'Private title typed by the user';

let db;
before(async () => { db = await migratedDb(); });
after(async () => { await db.close(); });

/** Every place in the database where this text still appears: "schema.table.column" -> rows. */
async function whereNamed(text) {
  const { rows: columns } = await db.query(`
    SELECT c.table_schema AS s, c.table_name AS t, c.column_name AS col
    FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
    WHERE c.table_schema = ANY($1) ORDER BY 1, 2, c.ordinal_position`, [SCHEMAS]);
  const found = {};
  for (const { s, t, col } of columns) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM "${s}"."${t}" WHERE "${col}"::text LIKE '%' || $1 || '%'`, [text]);
    if (rows[0].n) found[`${s}.${t}.${col}`] = rows[0].n;
  }
  return found;
}

/** Fills the account. Returns the labels of the steps that failed, so one run shows them all. */
async function fillAccount({ user, friend, stranger, blocker }) {
  const failed = [];
  // As the database owner: for rows that only the server writes.
  const run = async (label, sql, params = []) => {
    try { return (await db.query(sql, params)).rows; }
    catch (error) { failed.push(`${label}: ${error.message}`); return []; }
  };
  // As a signed-in person, with the access rules applied: for what people create themselves.
  const runAs = async (who, label, sql, params = []) => {
    try { return (await asUser(db, who, (tx) => tx.query(sql, params))).rows; }
    catch (error) { failed.push(`${label}: ${error.message}`); return []; }
  };
  // The document tables are written through server functions that check who is signed in:
  // here the user is signed in, and the statement itself runs with the function's rights.
  const mine = async (label, sql, params = []) => {
    try {
      return (await db.transaction(async (tx) => {
        await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: user, role: 'authenticated' })]);
        return tx.query(sql, params);
      })).rows;
    } catch (error) { failed.push(`${label}: ${error.message}`); return []; }
  };
  const inAnHour = new Date(Date.now() + 3600e3).toISOString();

  // ── documents and everything that hangs off a document
  const doc = `doc-${user.slice(0, 8)}`;
  const [{ generation } = {}] = await mine('document',
    `INSERT INTO public.documents (id, user_id, name, page_count) VALUES ($1, $2, 'Lecture 1.pdf', 12) RETURNING generation`, [doc, user]);
  const child = [doc, user, generation];
  await mine('blank page', `INSERT INTO public.blank_pages (id, document_id, user_id, document_generation, insert_after_page, created_at) VALUES ('${doc}-bp', $1, $2, $3, 1, 1)`, child);
  await mine('bookmark', `INSERT INTO public.bookmarks (id, document_id, user_id, document_generation, virtual_index, label) VALUES ('${doc}-bm', $1, $2, $3, 2, 'start')`, child);
  await mine('favorite', `INSERT INTO public.document_favorites (document_id, user_id, document_generation) VALUES ($1, $2, $3)`, child);
  await mine('tag', `INSERT INTO public.document_tags (document_id, user_id, document_generation, tag) VALUES ($1, $2, $3, 'exam')`, child);
  await mine('drawing', `INSERT INTO public.drawings (id, document_id, user_id, document_generation, page_key) VALUES ('${doc}-dr', $1, $2, $3, '1')`, child);
  await mine('key term', `INSERT INTO public.key_terms (id, document_id, user_id, document_generation, term, definition) VALUES ('${doc}-kt', $1, $2, $3, 'mitosis', 'cell division')`, child);
  await mine('page image', `INSERT INTO public.page_image_annotations (document_id, user_id, document_generation, page_number) VALUES ($1, $2, $3, 1)`, child);
  await mine('text note', `INSERT INTO public.text_notes (id, document_id, user_id, document_generation, page_key, x, y, width, height) VALUES ('${doc}-tn', $1, $2, $3, '1', 0, 0, 10, 10)`, child);
  await mine('session state', `INSERT INTO public.session_state (doc_id, user_id, document_generation) VALUES ($1, $2, $3)`, child);
  await mine('study session', `INSERT INTO public.study_sessions (document_id, user_id, document_generation, duration_seconds) VALUES ($1, $2, $3, 60)`, child);
  const [deck = {}] = await mine('flashcard deck', `INSERT INTO public.flashcard_decks (doc_id, user_id, document_generation, name) VALUES ($1, $2, $3, 'Deck') RETURNING id`, child);
  await mine('flashcard', `INSERT INTO public.flashcards (doc_id, user_id, document_generation, deck_id, page_num, question, answer) VALUES ($1, $2, $3, $4, 1, 'q', 'a')`, [...child, deck.id]);
  await run('ai chat message', `INSERT INTO public.ai_chat_messages (document_id, user_id, role, content) VALUES ($1, $2, 'user', 'explain page 1')`, [doc, user]);
  const [post = {}] = await mine('post', `INSERT INTO public.community_posts (user_id, document_id, document_generation, title, description) VALUES ($2, $1, $3, 'My notes', 'for the exam') RETURNING id`, child);

  // ── a recording: the note and the private record of where its audio lives
  const noteId = randomUUID();
  const [operation = {}] = await run('recording record', `
    INSERT INTO recording_private.operations (note_id, owner_id, scope, scope_id, document_generation, object_path, state, mime, byte_size, page_number, duration, recorded_at, title)
    VALUES ($1, $2, 'document', $3, $4, $5, 'published', 'audio/webm', 10, '1', 1, now(), '${RECORDING_TITLE}') RETURNING id`, [noteId, user, doc, generation, `${user}/${noteId}.webm`]);
  await mine('voice note', `INSERT INTO public.voice_notes (id, document_id, user_id, document_generation, page_number, recording_operation_id) VALUES ($4, $1, $2, $3, '1', $5)`, [...child, noteId, operation.id]);

  // ── people
  await run('friendship sent', `INSERT INTO public.friendships (requester_id, receiver_id, status) VALUES ($1, $2, 'accepted')`, [user, friend]);
  await run('friendship received', `INSERT INTO public.friendships (requester_id, receiver_id) VALUES ($2, $1)`, [user, stranger]);
  await run('follows', `INSERT INTO public.follows (follower_id, following_id) VALUES ($1, $2), ($2, $1)`, [user, friend]);
  const [message = {}] = await run('message sent', `INSERT INTO public.direct_messages (sender_id, recipient_id, content) VALUES ($1, $2, 'hello') RETURNING id`, [user, friend]);
  await run('message received', `INSERT INTO public.direct_messages (sender_id, recipient_id, content) VALUES ($2, $1, 'hi back')`, [user, friend]);
  await run('notification that names the user', `INSERT INTO public.notifications (user_id, type, data) VALUES ($2, 'room_invite', jsonb_build_object('inviter_id', $1::text))`, [user, friend]);
  await run('block made', `INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($1, $2)`, [user, blocker]);
  await run('block received', `INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES ($2, $1)`, [user, blocker]);
  await run('referrals', `INSERT INTO public.referrals (referrer_id, referred_id, ip_address) VALUES ($1, $2, '203.0.113.7'), ($3, $1, '203.0.113.8')`, [user, friend, stranger]);

  // ── community: somebody else's post that the user reacted to, and reports in every direction
  const [theirPost = {}] = await runAs(friend, 'their post', `INSERT INTO public.community_posts (user_id, title, description) VALUES ($1, 'Friend notes', 'd') RETURNING id`, [friend]);
  await run('like and comment on their post', `WITH l AS (INSERT INTO public.post_likes (post_id, user_id) VALUES ($1, $2)) INSERT INTO public.post_comments (post_id, user_id, content) VALUES ($1, $2, 'nice')`, [theirPost.id, user]);
  await run('their like and comment on the user\'s post', `WITH l AS (INSERT INTO public.post_likes (post_id, user_id) VALUES ($1, $2)) INSERT INTO public.post_comments (post_id, user_id, content) VALUES ($1, $2, 'thanks')`, [post.id, friend]);
  await runAs(user, 'report made by the user', `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, 'post', $2, 'spam')`, [user, theirPost.id]);
  await runAs(friend, 'report about the user', `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, 'message', $2, 'harassment')`, [friend, message.id]);
  await run('moderator', `INSERT INTO public.moderators (user_id) VALUES ($1)`, [user]);
  const [handled = {}] = await runAs(stranger, 'report the user will handle',
    `INSERT INTO public.content_reports (reporter_id, target_type, target_id, reason) VALUES ($1, 'post', $2, 'other') RETURNING id`, [stranger, theirPost.id]);
  await run('report resolved by the user', `UPDATE public.content_reports SET status = 'dismissed', resolved_at = now(), resolved_by = $1 WHERE id = $2`, [user, handled.id]);

  // ── a room the user hosts, and a room somebody else hosts that the user is in
  const hosted = randomUUID();
  const joined = randomUUID();
  const room = (label, id, host) => run(label, `
    INSERT INTO public.study_rooms (id, host_user_id, document_name, pdf_path, status, max_members, expires_at)
    VALUES ($1, $2, 'Lecture 1.pdf', $4, 'active', 5, $3)`, [id, host, inAnHour, `${host}/rooms/${id}/Lecture 1.pdf`]);
  await room('hosted room', hosted, user);
  await room('joined room', joined, friend);
  await run('members', `INSERT INTO public.room_members (room_id, user_id) VALUES ($1, $3), ($1, $4), ($2, $4), ($2, $3)`, [hosted, joined, user, friend]);
  for (const [label, roomId, author] of [['hosted room, own', hosted, user], ['hosted room, guest', hosted, friend], ['joined room, own', joined, user], ['joined room, host', joined, friend]]) {
    await run(`stroke: ${label}`, `INSERT INTO public.room_strokes (room_id, page_key, user_id, stroke) VALUES ($1, 'pdf:1', $2, $3::jsonb)`,
      [roomId, author, JSON.stringify({ id: 'local-id', tool: 'pen', penType: 'normal', color: '#111111', size: 2, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], canvasW: 800, canvasH: 1000 })]);
    await run(`blank page: ${label}`, `INSERT INTO public.room_blank_pages (id, room_id, created_at, created_by) VALUES ($1, $2, 1, $3)`, [`rbp-${randomUUID()}`, roomId, author]);
    await run(`document change: ${label}`, `INSERT INTO public.room_document_events (id, room_id, user_id, file_name) VALUES ((SELECT coalesce(max(id), 0) + 1 FROM public.room_document_events), $1, $2, 'Lecture 2.pdf')`, [roomId, author]);
  }
  await run('room drawings', `INSERT INTO public.room_drawings (room_id, page_number, data) VALUES ($1, 1, '[]'), ($2, 1, '[]')`, [hosted, joined]);
  await run('invitation sent', `INSERT INTO public.room_invitations (room_id, inviter_id, invitee_id, expires_at) VALUES ($1, $2, $3, $4)`, [hosted, user, stranger, inAnHour]);
  await run('invitation received', `INSERT INTO public.room_invitations (room_id, inviter_id, invitee_id, expires_at) VALUES ($1, $3, $2, $4)`, [joined, user, friend, inAnHour]);
  for (const [label, roomId, author] of [['hosted room', hosted, friend], ['joined room', joined, user]]) {
    const id = randomUUID();
    const [op = {}] = await run(`room recording record: ${label}`, `
      INSERT INTO recording_private.operations (note_id, owner_id, scope, scope_id, object_path, state, mime, byte_size, page_number, duration, recorded_at)
      VALUES ($1, $2, 'room', $3, $4, 'published', 'audio/webm', 10, '1', 1, now()) RETURNING id`, [id, author, roomId, `rooms/${roomId}/${id}.webm`]);
    await run(`room voice note: ${label}`, `INSERT INTO public.room_voice_notes (id, room_id, user_id, recording_operation_id) VALUES ($1, $2, $3, $4)`, [id, roomId, author, op.id]);
  }

  // ── account, billing, devices, settings
  await run('subscription', `INSERT INTO public.subscriptions (user_id, plan, status, stripe_customer_id, stripe_subscription_id) VALUES ($1, 'premium', 'canceled', 'cus_deleted', 'sub_deleted')`, [user]);
  await run('checkout attempt', `INSERT INTO public.billing_checkout_attempts (user_id, plan, billing, email, return_origin, expires_at) VALUES ($1, 'pro', 'yearly', $2, 'https://app.example', 1)`, [user, `${user}@test.local`]);
  await run('ai usage', `INSERT INTO public.ai_usage (user_id, month) VALUES ($1, '2026-12')`, [user]);
  await run('ai reservation', `INSERT INTO public.ai_request_reservations (user_id, month) VALUES ($1, '2026-12')`, [user]);
  await run('device', `INSERT INTO public.active_sessions (user_id, session_id) VALUES ($1, 'device-1')`, [user]);
  await run('preferences', `INSERT INTO public.user_preferences (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [user]);
  await run('settings', `INSERT INTO public.user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [user]);

  // ── the "office" area
  await run('office profile', `INSERT INTO public.office_profiles (id) VALUES ($1) ON CONFLICT DO NOTHING`, [user]);
  for (const [table, columns, values] of [
    ['office_certificates', 'name, issuer', `'Cert', 'Issuer'`], ['office_cv_skills', 'name', `'Skill'`],
    ['office_education', 'period, institution, degree', `'2020', 'Uni', 'BSc'`], ['office_experiences', 'period, company, role', `'2021', 'Co', 'Dev'`],
    ['office_ideas', 'title', `'Idea'`], ['office_languages', 'name', `'English'`], ['office_learning_tracks', 'name', `'Track'`],
    ['office_nodes', 'kind, name', `'folder', 'Folder'`], ['office_notes', 'title', `'Note'`], ['office_projects', 'title, slug', `'Project', 'project'`],
    ['office_files', 'name, storage_path', `'cv.pdf', '${user}/office/cv.pdf'`],
  ]) await run(table, `INSERT INTO public.${table} (user_id, ${columns}) VALUES ($1, ${values})`, [user]);

  return { failed, doc, hosted, joined, theirPost: theirPost.id };
}

test('deleting an account leaves nothing in the database that names the user', async () => {
  const [user, friend, stranger, blocker] = [await makeUser(db, { plan: 'premium' }), await makeUser(db, { plan: 'premium' }), await makeUser(db), await makeUser(db)];
  const seeded = await fillAccount({ user, friend, stranger, blocker });
  assert.deepEqual(seeded.failed, [], 'the test data could not be created');

  const before = await whereNamed(user);
  // The point of the test is breadth: make sure the account really was everywhere.
  for (const table of ['documents', 'drawings', 'text_notes', 'voice_notes', 'flashcards', 'ai_chat_messages', 'community_posts', 'post_comments', 'post_likes',
    'direct_messages', 'friendships', 'follows', 'notifications', 'user_blocks', 'content_reports', 'study_rooms', 'room_members', 'room_strokes',
    'room_blank_pages', 'room_voice_notes', 'room_invitations', 'subscriptions', 'billing_checkout_attempts', 'active_sessions', 'office_files', 'profiles']) {
    assert.ok(Object.keys(before).some((place) => place.startsWith(`public.${table}.`)), `test data missing in ${table}`);
  }
  assert.ok(Object.keys(before).length >= 60, `only ${Object.keys(before).length} places held the user before deletion`);

  const { error } = await supabaseOver(db).rpc('delete_user_account', { p_user_id: user });
  assert.equal(error, null);

  // Nothing: not the id, and not the user's own words.
  assert.deepEqual(await whereNamed(user), {});
  assert.deepEqual(await whereNamed(RECORDING_TITLE), {});
  // The work list still holds the friend's recording from the room that was deleted with the
  // account: its audio has to be removed from storage, and the friend still exists.
  const { rows: left } = await db.query('SELECT owner_id, state FROM recording_private.operations');
  assert.deepEqual(left, [{ owner_id: friend, state: 'deleting' }]);

  // The friend's own things are still there, including their room, with the deleted user's traces gone.
  const count = async (sql, params) => (await db.query(sql, params)).rows[0].n;
  assert.equal(await count('SELECT count(*)::int AS n FROM public.profiles WHERE id = ANY($1)', [[friend, stranger, blocker]]), 3);
  assert.equal(await count('SELECT count(*)::int AS n FROM public.study_rooms WHERE id = $1', [seeded.joined]), 1);
  assert.equal(await count('SELECT count(*)::int AS n FROM public.study_rooms WHERE id = $1', [seeded.hosted]), 0, 'the room the user hosted is gone');
  assert.equal(await count('SELECT count(*)::int AS n FROM public.room_strokes WHERE room_id = $1', [seeded.joined]), 1, 'only the host\'s own stroke is left');
  assert.equal(await count('SELECT count(*)::int AS n FROM public.room_blank_pages WHERE room_id = $1', [seeded.joined]), 2, 'pages the user added to someone else\'s room stay, without their name');
  assert.equal(await count('SELECT count(*)::int AS n FROM public.community_posts WHERE id = $1', [seeded.theirPost]), 1);
  assert.equal(await count('SELECT count(*)::int AS n FROM public.post_comments WHERE post_id = $1', [seeded.theirPost]), 0);
  // Reports written by other people survive, so a moderator can still act on them.
  assert.equal(await count('SELECT count(*)::int AS n FROM public.content_reports WHERE reporter_id = ANY($1)', [[friend, stranger]]), 2);
});

test('a recording whose audio is still in storage is kept for the worker, without the title, and goes when the file does', async () => {
  const { runRecordingRecoveryWorker } = loadSource('src/lib/server/recordingWorker.ts');
  const [user, survivor] = [await makeUser(db, { plan: 'premium' }), await makeUser(db, { plan: 'premium' })];
  await db.query(`INSERT INTO storage.buckets (id, name, public) VALUES ('voice-notes', 'voice-notes', false) ON CONFLICT (id) DO NOTHING`);

  // The upload reached storage but the app never confirmed it: the file exists, the note does not.
  const unconfirmedUpload = async (owner) => {
    const documentId = `doc-${randomUUID()}`;
    const { rows: [document] } = await asUser(db, owner, (tx) => tx.query(
      `INSERT INTO public.documents (id, user_id, name) VALUES ($1, $2, 'Lecture.pdf') RETURNING generation`, [documentId, owner]));
    const noteId = randomUUID();
    const objectPath = `${owner}/${noteId}.webm`;
    const { rows: [operation] } = await db.query(`
      INSERT INTO recording_private.operations (note_id, owner_id, scope, scope_id, document_generation, object_path, state, mime, byte_size, page_number, duration, recorded_at, title, next_attempt_at)
      VALUES ($1, $2, 'document', $3, $4, $5, 'awaiting_upload', 'audio/webm', 10, '1', 1, now(), '${RECORDING_TITLE}', now() - interval '1 minute') RETURNING id`,
      [noteId, owner, documentId, document.generation, objectPath]);
    await db.query(`INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('voice-notes', $1, '{"size": 10, "mimetype": "audio/webm"}')`, [objectPath]);
    return { id: operation.id, objectPath };
  };
  const orphaned = await unconfirmedUpload(user);
  const others = await unconfirmedUpload(survivor);
  const inStorage = async (objectPath) => (await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'voice-notes' AND name = $1`, [objectPath])).rows[0].n === 1;
  const operation = async (id) => (await db.query('SELECT state, title FROM recording_private.operations WHERE id = $1', [id])).rows;

  // The real worker, with the database behind it and a storage that removes the file's row.
  const removed = [];
  const server = {
    ...supabaseOver(db),
    storage: { from: (bucket) => ({ remove: async (paths) => {
      for (const path of paths) { removed.push(`${bucket}/${path}`); await db.query('DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2', [bucket, path]); }
      return { error: null };
    } }) },
  };

  assert.equal((await server.rpc('delete_user_account', { p_user_id: user })).error, null);
  assert.deepEqual(await operation(orphaned.id), [{ state: 'awaiting_upload', title: null }], 'kept so the file can be removed, without the user\'s words');
  assert.deepEqual(await operation(others.id), [{ state: 'awaiting_upload', title: RECORDING_TITLE }], 'another person\'s recording is untouched');
  assert.equal(await inStorage(orphaned.objectPath), true);

  // First pass: the worker sees that the recording belongs to nothing any more and marks it for removal.
  // Second pass: it removes the file and reports the job done.
  await runRecordingRecoveryWorker(server, { limit: 20 });
  await db.query(`UPDATE recording_private.operations SET next_attempt_at = now() - interval '1 minute' WHERE id = $1`, [orphaned.id]);
  await runRecordingRecoveryWorker(server, { limit: 20 });

  // (The worker may also finish jobs left by the tests above; only these two files matter here.)
  assert.ok(removed.includes(`voice-notes/${orphaned.objectPath}`), 'the deleted account\'s file is removed');
  assert.ok(!removed.includes(`voice-notes/${others.objectPath}`), 'the other person\'s file is not');
  assert.equal(await inStorage(orphaned.objectPath), false);
  assert.deepEqual(await whereNamed(user), {}, 'with the file gone, nothing names the deleted account');

  // For somebody who still has an account nothing changes: their recording was published, not removed,
  // and a finished removal still leaves its marker.
  assert.equal(await inStorage(others.objectPath), true);
  assert.equal((await operation(others.id))[0].state, 'published');
  await asUser(db, survivor, (tx) => tx.query('DELETE FROM public.voice_notes WHERE recording_operation_id = $1', [others.id]));
  await db.query(`UPDATE recording_private.operations SET next_attempt_at = now() - interval '1 minute' WHERE id = $1`, [others.id]);
  await runRecordingRecoveryWorker(server, { limit: 20 });
  assert.deepEqual(await operation(others.id), [{ state: 'deleted', title: RECORDING_TITLE }]);
});

test('only the server can delete an account, and only the one it names', async () => {
  const [user, bystander] = [await makeUser(db), await makeUser(db)];
  const exists = async (id) => (await db.query('SELECT count(*)::int AS n FROM auth.users WHERE id = $1', [id])).rows[0].n === 1;

  // A signed-in user cannot call it, not even for themselves (the server checks the session first).
  const own = await rejects(asUser(db, user, (tx) => tx.query('SELECT public.delete_user_account($1)', [user])));
  assert.equal(own.code, '42501');
  const others = await rejects(asUser(db, user, (tx) => tx.query('SELECT public.delete_user_account($1)', [bystander])));
  assert.equal(others.code, '42501');
  assert.equal(await exists(user), true);
  assert.equal(await exists(bystander), true);

  assert.equal((await supabaseOver(db).rpc('delete_user_account', { p_user_id: user })).error, null);
  assert.equal(await exists(user), false);
  assert.equal(await exists(bystander), true, 'nobody else is touched');
  // Deleting an account that is already gone is not an error (a retry after a timeout).
  assert.equal((await supabaseOver(db).rpc('delete_user_account', { p_user_id: user })).error, null);
});

// ── the route: files in storage, the subscription at Stripe, then the database ──
/** Storage that lists one folder level at a time, like Supabase Storage does. */
function fakeStorage(files) {
  const buckets = new Map(Object.entries(files).map(([bucket, paths]) => [bucket, new Set(paths)]));
  return {
    buckets,
    from(bucket) {
      const paths = buckets.get(bucket) ?? new Set();
      return {
        async list(prefix, { limit, offset }) {
          const names = new Map();
          for (const path of paths) {
            if (!path.startsWith(`${prefix}/`)) continue;
            const [name, ...deeper] = path.slice(prefix.length + 1).split('/');
            names.set(name, deeper.length === 0);
          }
          const entries = [...names].sort(([a], [b]) => a.localeCompare(b)).map(([name, isFile]) => (isFile ? { name, id: `id-${name}` } : { name, id: null }));
          return { data: entries.slice(offset, offset + limit), error: null };
        },
        async remove(list) { for (const path of list) paths.delete(path); return { error: null }; },
      };
    },
  };
}

test('the delete-account route removes the user\'s files, ends the subscription, then deletes the account', async () => {
  const [user, friend, stranger, blocker] = [await makeUser(db, { plan: 'premium' }), await makeUser(db, { plan: 'premium' }), await makeUser(db), await makeUser(db)];
  const seeded = await fillAccount({ user, friend, stranger, blocker });
  assert.deepEqual(seeded.failed, []);
  await db.query(`UPDATE public.subscriptions SET status = 'active' WHERE user_id = $1`, [user]);
  const ownRoomNote = (await db.query('SELECT id FROM public.room_voice_notes WHERE user_id = $1 AND room_id = $2', [user, seeded.joined])).rows[0].id;

  const theirs = {
    avatars: [`${friend}/avatar.png`],
    pdfs: [`${friend}/their.pdf`, `${friend}/rooms/${seeded.joined}/Lecture 1.pdf`],
    'voice-notes': [`${friend}/their-note.webm`, `rooms/${seeded.joined}/their-room-note.webm`],
  };
  const storage = fakeStorage({
    avatars: [`${user}/avatar.png`, ...theirs.avatars],
    pdfs: [`${user}/Lecture 1.pdf`, `${user}/rooms/${seeded.hosted}/Lecture 1.pdf`, ...theirs.pdfs],
    'voice-notes': [
      `${user}/note-1.webm`, `${user}/note-2.mp4`,
      // a guest's recording in the room the user hosts goes with the room;
      `rooms/${seeded.hosted}/guest-note.webm`,
      // the user's own recording in somebody else's room goes too, the others in that room stay.
      `rooms/${seeded.joined}/${ownRoomNote}.webm`,
      ...theirs['voice-notes'],
    ],
  });

  const cancelled = [];
  let stripeDown = true;
  const env = { NEXT_PUBLIC_SUPABASE_URL: 'http://localhost', SUPABASE_SERVICE_ROLE_KEY: 'placeholder', STRIPE_SECRET_KEY: 'sk_test_placeholder_never_sent' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const { POST } = loadSource('src/app/api/account/delete/route.ts', {
      'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
      '@supabase/supabase-js': { createClient: () => ({
        ...supabaseOver(db), storage,
        auth: { getUser: async (token) => (token === 'token-of-the-user' ? { data: { user: { id: user } }, error: null } : { data: { user: null }, error: { message: 'bad token' } }) },
      }) },
      stripe: { default: class { constructor() { this.subscriptions = { cancel: async (id) => { if (stripeDown) throw new Error('Stripe is unreachable'); cancelled.push(id); } }; } } },
    });
    const request = (token, body = '{}') => new Request('http://localhost/api/account/delete', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body });
    const stillThere = async () => (await db.query('SELECT count(*)::int AS n FROM auth.users WHERE id = $1', [user])).rows[0].n === 1;

    // Somebody else's token, naming the user in the body: refused, nothing touched.
    assert.equal((await POST(request('token-of-someone-else', JSON.stringify({ userId: user })))).status, 401);
    // The subscription cannot be ended: the account must not be deleted while it would keep charging.
    assert.equal((await POST(request('token-of-the-user'))).status, 500);
    assert.equal(await stillThere(), true);
    assert.equal(storage.buckets.get('pdfs').has(`${user}/Lecture 1.pdf`), true, 'no file is removed before billing is settled');

    stripeDown = false;
    assert.deepEqual(await POST(request('token-of-the-user')), { body: { ok: true }, status: 200 });
    assert.deepEqual(cancelled, ['sub_deleted']);
    assert.equal(await stillThere(), false);
    for (const [bucket, kept] of Object.entries(theirs)) {
      assert.deepEqual([...storage.buckets.get(bucket)].sort(), [...kept].sort(), `${bucket}: only other people's files are left`);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
