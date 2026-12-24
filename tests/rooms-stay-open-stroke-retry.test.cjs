// Study rooms: a room survives its last member leaving, the 6-hour limit
// cannot be moved by the host, strokes are checked by the database and by the
// client, and a stroke that fails to save is sent again.
// The database tests run against a fresh database built from
// supabase/migrations, acting as real users.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSource } = require('./load-source.cjs');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const stroke = (extra = {}) => ({ id: 'local-id', tool: 'pen', penType: 'normal', color: '#111111', size: 2, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], canvasW: 800, canvasH: 1000, ...extra });

let db;
test.before(async () => { db = await migratedDb(); });
test.after(async () => { await db?.close(); });

const newRoom = async (host, extra = '') => (await asUser(db, host, (tx) => tx.query(
  `INSERT INTO public.study_rooms (id, host_user_id, document_name, pdf_path, status, max_members, expires_at ${extra ? ', created_at' : ''})
   VALUES (gen_random_uuid(), $1::uuid, 'Doc', $1::text || '/doc.pdf', $2, 5, now() + interval '6 hours' ${extra})
   RETURNING id, status, created_at, expires_at`, [host, extra ? 'closed' : 'active']))).rows[0];
// The database owner (migrations, the scheduled job, the service role): no signed-in user.
// (An empty claims object, because a setting that was once set reads back as '' in this test database.)
const owner = (sql, params = []) => db.transaction(async (tx) => { await tx.query(`SELECT set_config('request.jwt.claims', '{}', true)`); return tx.query(sql, params); });
const room = async (id) => (await owner('SELECT status, created_at, expires_at, empty_since FROM public.study_rooms WHERE id = $1', [id])).rows[0];
const join = (user, id) => asUser(db, user, async (tx) => (await tx.query('SELECT public.join_room_atomic($1) AS result', [id])).rows[0].result);

// ── a room survives its last member leaving ────────────────────────────────
test('the last member leaving (a reload, a discarded tab) does not end the room', async () => {
  const host = await makeUser(db, { plan: 'premium' });
  const { id } = await newRoom(host);
  assert.equal(await join(host, id), 'joined');
  assert.equal((await room(id)).empty_since, null);

  // The page reloads: "leave" is sent, then the host joins again.
  const left = await asUser(db, host, async (tx) => (await tx.query('SELECT public.leave_room_atomic($1) AS result', [id])).rows[0].result);
  assert.equal(left, 'last');
  let state = await room(id);
  assert.equal(state.status, 'active', 'the room is still open');
  assert.ok(state.empty_since, 'and marked as empty since now');

  // The 10-minute job runs in that moment. The room is old, but it emptied seconds ago.
  await owner(`UPDATE public.study_rooms SET created_at = now() - interval '2 hours' WHERE id = $1`, [id]);
  await owner('SELECT public.close_expired_rooms()');
  assert.equal((await room(id)).status, 'active');

  assert.equal(await join(host, id), 'joined');
  assert.equal((await room(id)).empty_since, null, 'somebody is in the room again');

  // The keepalive request on tab close uses the service function.
  assert.equal((await owner('SELECT public.leave_room_atomic($1, $2) AS result', [id, host])).rows[0].result, true);
  assert.equal((await room(id)).status, 'active');
});

test('a room that stays empty for more than 10 minutes is closed by the job, and a closed room cannot be joined', async () => {
  const host = await makeUser(db, { plan: 'premium' });
  const { id } = await newRoom(host);
  await join(host, id);
  await owner('SELECT public.leave_room_atomic($1, $2)', [id, host]);
  await owner(`UPDATE public.study_rooms SET empty_since = now() - interval '9 minutes' WHERE id = $1`, [id]);
  await owner('SELECT public.close_expired_rooms()');
  assert.equal((await room(id)).status, 'active', 'still inside the grace period');
  await owner(`UPDATE public.study_rooms SET empty_since = now() - interval '11 minutes' WHERE id = $1`, [id]);
  await owner('SELECT public.close_expired_rooms()');
  assert.equal((await room(id)).status, 'closed');
  assert.equal(await join(host, id), 'closed');

  // A room nobody ever joined is still closed 10 minutes after it was created.
  const never = await newRoom(host);
  await owner('SELECT public.close_expired_rooms()');
  assert.equal((await room(never.id)).status, 'active');
  await owner(`UPDATE public.study_rooms SET created_at = now() - interval '11 minutes' WHERE id = $1`, [never.id]);
  await owner('SELECT public.close_expired_rooms()');
  assert.equal((await room(never.id)).status, 'closed');

  // A room with somebody in it is closed only by its expiry.
  const busy = await newRoom(host);
  await join(host, busy.id);
  await owner(`UPDATE public.study_rooms SET created_at = now() - interval '5 hours' WHERE id = $1`, [busy.id]);
  await owner('SELECT public.close_expired_rooms()');
  assert.equal((await room(busy.id)).status, 'active');
  await owner(`UPDATE public.study_rooms SET expires_at = now() - interval '1 minute' WHERE id = $1`, [busy.id]);
  await owner('SELECT public.close_expired_rooms()');
  assert.equal((await room(busy.id)).status, 'closed');
});

// ── the 6-hour limit ───────────────────────────────────────────────────────
test('the host cannot move the start time, extend the room past 6 hours, or reopen it', async () => {
  const host = await makeUser(db, { plan: 'premium' });
  const created = await newRoom(host);
  const start = new Date(created.created_at).getTime();
  assert.ok(Math.abs(start - Date.now()) < 60_000);

  // The sequence from the audit: move created_at, then set a far expiry and "active".
  await asUser(db, host, (tx) => tx.query(`UPDATE public.study_rooms SET created_at = '2099-01-01T00:00:00Z' WHERE id = $1`, [created.id]));
  assert.equal(new Date((await room(created.id)).created_at).getTime(), start, 'the start time did not move');
  await asUser(db, host, (tx) => tx.query(`UPDATE public.study_rooms SET expires_at = '2099-01-01T06:00:00Z', status = 'active' WHERE id = $1`, [created.id]));
  let state = await room(created.id);
  assert.ok(new Date(state.expires_at).getTime() - start <= 6 * 3600e3 + 1000, 'the end stays within 6 hours of the start');

  // The host cannot pretend the room emptied later than it did.
  await asUser(db, host, (tx) => tx.query(`UPDATE public.study_rooms SET empty_since = now() + interval '1 year' WHERE id = $1`, [created.id]));
  assert.equal((await room(created.id)).empty_since, null);

  // Ending the room works; opening it again does not.
  await asUser(db, host, (tx) => tx.query(`UPDATE public.study_rooms SET status = 'closed' WHERE id = $1`, [created.id]));
  assert.equal((await room(created.id)).status, 'closed');
  const reopen = await rejects(asUser(db, host, (tx) => tx.query(`UPDATE public.study_rooms SET status = 'active' WHERE id = $1`, [created.id])));
  assert.match(reopen.message, /cannot be opened again/);
  assert.equal((await room(created.id)).status, 'closed');

  // A new room starts now and open, whatever the request says.
  const backdated = await newRoom(host, `, '2020-01-01T00:00:00Z'`);
  assert.equal(backdated.status, 'active');
  assert.ok(Math.abs(new Date(backdated.created_at).getTime() - Date.now()) < 60_000);
  assert.ok(new Date(backdated.expires_at).getTime() - Date.now() <= 6 * 3600e3 + 1000);
});

// ── strokes are checked by the database ────────────────────────────────────
const insertStroke = (tx, user, roomId, payload, extra = {}) => tx.query(
  `INSERT INTO public.room_strokes (id, room_id, page_key, user_id, stroke ${extra.seq ? ', seq' : ''})
   VALUES ($1, $2, $3, $4, $5::jsonb ${extra.seq ? `, ${extra.seq}` : ''}) RETURNING id, seq, stroke`,
  [extra.id ?? crypto.randomUUID(), roomId, extra.pageKey ?? 'pdf:1', user, JSON.stringify(payload)]);

test('a stroke is stored under its own id and the server decides its order', async () => {
  const host = await makeUser(db, { plan: 'premium' });
  const { id } = await newRoom(host);
  await join(host, id);
  const first = (await asUser(db, host, (tx) => insertStroke(tx, host, id, stroke()))).rows[0];
  assert.equal(first.stroke.id, first.id, 'the payload carries the row id');
  // A payload that names the first stroke's id, with a huge sequence number, replaces nothing.
  const second = (await asUser(db, host, (tx) => insertStroke(tx, host, id, stroke({ id: first.id, seq: 1 }), { seq: 9007199254740991n }))).rows[0];
  assert.notEqual(second.id, first.id);
  assert.equal(second.stroke.id, second.id);
  assert.equal('seq' in second.stroke, false);
  assert.ok(Number(second.seq) > Number(first.seq) && Number(second.seq) < 1e9, 'the order is the server\'s');
  const third = (await asUser(db, host, (tx) => insertStroke(tx, host, id, stroke({ tool: 'eraser', compositeMode: 'destination-out', points: [{ x: 5.5, y: -3 }] })))).rows[0];
  assert.ok(Number(third.seq) > Number(second.seq));

  // The same stroke sent again (its first answer was lost) is a duplicate, not a second stroke.
  const again = await rejects(asUser(db, host, (tx) => insertStroke(tx, host, id, stroke(), { id: first.id })));
  assert.equal(again.code, '23505');
});

test('rows that are not drawable strokes are refused', async () => {
  const host = await makeUser(db, { plan: 'premium' });
  const { id } = await newRoom(host);
  await join(host, id);
  const bad = {
    'points holding null (crashed every member\'s canvas)': stroke({ points: [null, null] }),
    'points that are not a list': stroke({ points: 'x' }),
    'no points': stroke({ points: [] }),
    'a point without numbers': stroke({ points: [{ x: '1', y: 2 }] }),
    'a coordinate far outside any page': stroke({ points: [{ x: 1e9, y: 2 }] }),
    'too many points': stroke({ points: Array.from({ length: 20001 }, () => ({ x: 1, y: 1 })) }),
    'an unknown tool': stroke({ tool: 'script' }),
    'an unknown pen type': stroke({ penType: 'laser' }),
    'an unknown blend mode': stroke({ compositeMode: 'copy' }),
    'a size that is not a number': stroke({ size: '2' }),
    'a huge size': stroke({ size: 1e6 }),
    'no canvas size': stroke({ canvasW: undefined }),
    'a colour that is not text': stroke({ color: { r: 1 } }),
    'a payload that is a list': [stroke()],
  };
  for (const [what, payload] of Object.entries(bad)) {
    const error = await rejects(asUser(db, host, (tx) => insertStroke(tx, host, id, payload)));
    assert.equal(error.code, 'RMS02', what);
  }
  assert.equal((await owner('SELECT count(*)::int AS n FROM public.room_strokes WHERE room_id = $1', [id])).rows[0].n, 0);
});

test('nobody draws in a room that has ended, and only members draw', async () => {
  const host = await makeUser(db, { plan: 'premium' });
  const outsider = await makeUser(db, { plan: 'premium' });
  const { id } = await newRoom(host);
  await join(host, id);
  const saved = (await asUser(db, host, (tx) => insertStroke(tx, host, id, stroke()))).rows[0];
  const denied = await rejects(asUser(db, outsider, (tx) => insertStroke(tx, outsider, id, stroke())));
  assert.match(denied.message, /row-level security/);

  await asUser(db, host, (tx) => tx.query(`UPDATE public.study_rooms SET status = 'closed' WHERE id = $1`, [id]));
  const ended = await rejects(asUser(db, host, (tx) => insertStroke(tx, host, id, stroke())));
  assert.equal(ended.code, 'RMS01');
  // A stroke that was saved before the room ended still answers "already saved" when sent again.
  const again = await rejects(asUser(db, host, (tx) => insertStroke(tx, host, id, stroke(), { id: saved.id })));
  assert.equal(again.code, '23505');
});

// ── the client checks strokes too ──────────────────────────────────────────
test('a stroke is checked before it is drawn, and the row id is its identity', () => {
  const { checkedRoomStroke, mergeRoomStroke } = loadSource('src/lib/roomStrokes.ts');
  const good = checkedRoomStroke({ ...stroke(), seq: '12', extra: 'dropped' }, 'row-1');
  assert.deepEqual(good, { seq: 12, id: 'row-1', tool: 'pen', penType: 'normal', color: '#111111', size: 2, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], canvasW: 800, canvasH: 1000 });
  assert.equal(checkedRoomStroke(stroke()).id, 'local-id', 'a local stroke keeps its own id');
  assert.equal(checkedRoomStroke(stroke({ penType: undefined })).penType, 'normal');
  assert.equal(checkedRoomStroke(stroke({ compositeMode: 'destination-out' })).compositeMode, 'destination-out');
  for (const bad of [null, 'x', [stroke()], stroke({ points: [null, null] }), stroke({ points: [] }), stroke({ points: 'x' }), stroke({ points: [{ x: NaN, y: 1 }] }),
    stroke({ points: [{ x: 1e9, y: 1 }] }), stroke({ tool: 'script' }), stroke({ size: 0 }), stroke({ size: Infinity }), stroke({ canvasW: 0 }), stroke({ color: 7 }), stroke({ id: '' }),
    stroke({ compositeMode: 'copy' }), stroke({ points: Array.from({ length: 20001 }, () => ({ x: 1, y: 1 })) })]) {
    assert.equal(checkedRoomStroke(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
  // A row whose payload names another stroke's id does not replace that stroke.
  const victim = checkedRoomStroke({ ...stroke(), seq: 1 }, 'row-1');
  const attacker = checkedRoomStroke({ ...stroke({ id: 'row-1', color: '#ff0000' }), seq: 2 }, 'row-2');
  assert.deepEqual(mergeRoomStroke([victim], attacker).map(s => [s.id, s.color]), [['row-1', '#111111'], ['row-2', '#ff0000']]);

  // Every way a stroke reaches the canvas goes through the check, and one bad stroke cannot stop the replay.
  assert.match(read('src/hooks/useStudyRoom.ts'), /const stroke = checkedRoomStroke\(\{ \.\.\.row\.stroke, seq: Number\(row\.seq\) \}, row\.id\);\s+if \(stroke\) onStrokeRef\.current/);
  assert.match(read('src/lib/supabase/roomAnnotations.ts'), /const stroke = checkedRoomStroke\(\{ \.\.\.\(row\.stroke as object\), seq: Number\(row\.seq\) \}, String\(row\.id\)\);\s+if \(stroke\) rows\.push/);
  assert.match(read('src/app/room/[roomId]/RoomClient.tsx'), /const stroke = checkedRoomStroke\(incoming\);\s+if \(!stroke\) return false;/);
  assert.match(read('src/components/PDFScrollViewer.tsx'), /try \{\s+applyStrokeToCtx\(ctx, stroke,[^\n]+\n\s+\} catch \(error\) \{/);
});

// ── a stroke that fails to save is sent again ──────────────────────────────
function queueFixture(answers) {
  const { createRoomStrokeQueue } = loadSource('src/lib/roomStrokeQueue.ts');
  const sent = []; const saved = []; const states = []; const timers = [];
  const queue = createRoomStrokeQueue({
    send: async (pageKey, s) => { sent.push(s.id); const answer = answers.shift(); if (answer instanceof Error) throw answer; return answer; },
    onSaved: (pageKey, s, seq) => saved.push([pageKey, s.id, seq]),
    onChange: (state) => states.push(state),
    delays: [100, 200, 300],
    schedule: (callback, delay) => { const timer = { callback, delay, cancelled: false }; timers.push(timer); return timer; },
    cancel: (timer) => { timer.cancelled = true; },
  });
  const tick = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
  const fire = async () => { const timer = timers.filter(t => !t.cancelled).pop(); timer.cancelled = true; timer.callback(); await tick(); };
  return { queue, sent, saved, states, timers, tick, fire };
}

test('a stroke that could not be saved is sent again until it is, in the order drawn', async () => {
  const f = queueFixture([{ error: 'retry' }, Error('Failed to fetch'), { error: 'retry' }, { seq: 7 }, { seq: 8 }, { seq: 9 }]);
  f.queue.add('pdf:1', stroke({ id: 'a' })); await f.tick();
  assert.deepEqual(f.sent, ['a']); assert.deepEqual(f.saved, []);
  assert.deepEqual(f.states.at(-1), { waiting: 1, stalled: 0, refused: 0 }, 'one lost request is not worth a warning');
  assert.equal(f.timers.at(-1).delay, 100);

  // Strokes drawn meanwhile wait their turn: an eraser must not land before the ink it erases.
  f.queue.add('pdf:1', stroke({ id: 'b', tool: 'eraser' })); f.queue.add('pdf:2', stroke({ id: 'c' })); await f.tick();
  assert.deepEqual(f.sent, ['a']);

  await f.fire(); // second failure (the request threw)
  assert.deepEqual(f.states.at(-1), { waiting: 3, stalled: 3, refused: 0 }, 'now the user is told');
  assert.equal(f.timers.at(-1).delay, 200);
  await f.fire(); // third failure
  assert.equal(f.timers.at(-1).delay, 300);
  await f.fire(); // the connection is back
  assert.deepEqual(f.sent, ['a', 'a', 'a', 'a', 'b', 'c']);
  assert.deepEqual(f.saved, [['pdf:1', 'a', 7], ['pdf:1', 'b', 8], ['pdf:2', 'c', 9]]);
  assert.deepEqual(f.states.at(-1), { waiting: 0, stalled: 0, refused: 0 });
  assert.equal(f.queue.waiting(), 0);
});

test('"try now" and coming back online send at once; a refused stroke does not hold the others back', async () => {
  const f = queueFixture([{ error: 'retry' }, { error: 'refused' }, { seq: 3 }]);
  f.queue.add('pdf:1', stroke({ id: 'a' })); f.queue.add('pdf:1', stroke({ id: 'b' })); await f.tick();
  assert.deepEqual(f.sent, ['a']);
  f.queue.retryNow(); await f.tick();
  assert.equal(f.timers[0].cancelled, true, 'the pending pause is cancelled, not doubled');
  assert.deepEqual(f.sent, ['a', 'a', 'b']);
  assert.deepEqual(f.saved, [['pdf:1', 'b', 3]]);
  assert.deepEqual(f.states.at(-1), { waiting: 0, stalled: 0, refused: 1 });
});

test('leaving the room stops the queue', async () => {
  const f = queueFixture([{ error: 'retry' }, { seq: 1 }]);
  f.queue.add('pdf:1', stroke({ id: 'a' })); await f.tick();
  f.queue.stop();
  assert.equal(f.timers[0].cancelled, true);
  f.queue.retryNow(); f.queue.add('pdf:1', stroke({ id: 'b' })); await f.tick();
  assert.deepEqual(f.sent, ['a']);
});

test('saving a stroke tells "try again later" from "never"', async () => {
  const answers = [];
  const client = {
    auth: { getSession: async () => ({ data: { session: answers.session === null ? null : { user: { id: 'me' } } } }) },
    from: () => {
      const query = { insert(row) { query.row = row; return query; }, select() { return query; }, eq() { return query; },
        single: async () => answers.shift(), maybeSingle: async () => answers.shift() };
      client.last = query; return query;
    },
  };
  const { sendRoomStroke } = loadSource('src/lib/supabase/roomAnnotations.ts', {
    './dbShared': { sb: () => client, userId: async () => 'me' },
    './serverRecordingAdapter': { serverRecordingRecoveryEnabled: () => false },
    './recordingRecovery': {},
  });
  const send = () => sendRoomStroke('room', 'pdf:1', stroke({ id: 'stroke-1' }));
  const silence = console.warn; console.warn = () => {};
  try {
    answers.push({ data: { seq: '41' }, error: null });
    assert.deepEqual(await send(), { seq: 41 });
    assert.deepEqual({ id: client.last.row.id, room_id: client.last.row.room_id, user_id: client.last.row.user_id }, { id: 'stroke-1', room_id: 'room', user_id: 'me' }, 'the row id is the stroke id');
    answers.push({ data: null, error: { code: '23505', message: 'duplicate key' } }, { data: { seq: 41 } });
    assert.deepEqual(await send(), { seq: 41 }, 'already saved by the first attempt');
    answers.push({ data: null, error: { message: 'Failed to fetch' } });
    assert.deepEqual(await send(), { error: 'retry' });
    answers.push({ data: null, error: { code: '57014', message: 'statement timeout' } });
    assert.deepEqual(await send(), { error: 'retry' });
    for (const code of ['RMS01', 'RMS02', '42501', '23503']) {
      answers.push({ data: null, error: { code, message: 'refused' } });
      assert.deepEqual(await send(), { error: 'refused' }, code);
    }
    answers.session = null;
    assert.deepEqual(await send(), { error: 'retry' }, 'signed out for a moment (token refresh): try again');
  } finally { console.warn = silence; }
});

test('the room screen queues every stroke and tells the user when strokes are stuck', () => {
  const source = read('src/app/room/[roomId]/RoomClient.tsx');
  assert.match(source, /const handleStrokeComplete = useCallback\(\(pageKey: string, stroke: RoomStrokePayload\) => \{\s+appendStrokeLocal\(pageKey, stroke\);\s+strokeQueueRef\.current\?\.add\(pageKey, stroke\);/);
  assert.match(source, /send: \(pageKey, stroke\) => sendRoomStroke\(roomId, pageKey, stroke\),/);
  assert.match(source, /window\.addEventListener\('online', retry\);\s+return \(\) => \{ window\.removeEventListener\('online', retry\); queue\.stop\(\);/);
  assert.match(source, /not shared yet\. Trying again…/);
  assert.doesNotMatch(source, /STROKE_DIAG_[A-D]/, 'the leftover diagnostics are gone');
});
