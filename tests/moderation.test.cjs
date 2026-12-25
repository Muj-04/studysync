// The Reports screen for moderators: /api/moderation/reports, the moderators
// table, the page and the daily "reports waiting" check.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./load-source.cjs');

const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const json = (body, options) => ({ body, status: options?.status ?? 200, headers: options?.headers ?? {} });

const MOD = '11111111-1111-4111-8111-111111111111';
const ALICE = '22222222-2222-4222-8222-222222222222';
const BOB = '33333333-3333-4333-8333-333333333333';
const POST_ID = '44444444-4444-4444-8444-444444444444';
const R1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const R2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const R3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const R4 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';

function report(id, extra) {
  return {
    id, reporter_id: ALICE, reported_user_id: BOB, target_type: 'post', target_id: POST_ID, reason: 'spam', details: '',
    snapshot: 'Buy now', status: 'open', created_at: '2026-12-25T10:00:00Z', resolved_at: null, resolution_note: '', resolved_by: null, ...extra,
  };
}

/** A small stand-in for the Supabase service client: filters, update, delete, head counts. */
function fakeAdmin(user, moderatorIds = [MOD]) {
  const tables = {
    moderators: moderatorIds.map((user_id) => ({ user_id })),
    content_reports: [
      report(R1),
      report(R2, { reporter_id: MOD }),
      report(R3, { target_type: 'user', target_id: BOB, snapshot: 'bob' }),
      report(R4, { status: 'dismissed', resolved_at: '2026-12-25T11:00:00Z', resolution_note: 'not spam' }),
    ],
    profiles: [{ id: ALICE, username: 'alice', handle: null }, { id: BOB, username: null, handle: 'bob' }, { id: MOD, username: 'mod', handle: null }],
    community_posts: [{ id: POST_ID }],
    post_comments: [],
    direct_messages: [],
  };
  const writes = [];
  const from = (table) => {
    const state = { op: 'select', filters: [], patch: null, head: false };
    const rows = () => tables[table].filter((row) => state.filters.every((filter) => filter(row)));
    const run = () => {
      if (state.op === 'delete') {
        const hit = rows(); writes.push(`delete ${table} ${hit.length}`);
        tables[table] = tables[table].filter((row) => !hit.includes(row));
        return { data: null, error: null };
      }
      if (state.op === 'update') {
        const hit = rows(); writes.push(`update ${table} ${hit.length}`);
        hit.forEach((row) => Object.assign(row, state.patch));
        return { data: hit.map((row) => ({ id: row.id })), error: null };
      }
      if (state.head) return { data: null, count: rows().length, error: null };
      return { data: rows(), error: null };
    };
    const query = {
      select(_columns, options) { if (options?.head) state.head = true; return query; },
      update(patch) { state.op = 'update'; state.patch = patch; return query; },
      delete() { state.op = 'delete'; return query; },
      insert() { assert.fail('the route never inserts'); },
      eq(column, value) { state.filters.push((row) => row[column] === value); return query; },
      neq(column, value) { state.filters.push((row) => row[column] !== value); return query; },
      in(column, values) { state.filters.push((row) => values.includes(row[column])); return query; },
      order() { return query; },
      limit() { return query; },
      maybeSingle() { const result = run(); return Promise.resolve({ data: result.data?.[0] ?? null, error: null }); },
      then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
    };
    return query;
  };
  return { auth: { getUser: async () => ({ data: { user }, error: null }) }, from, rpc: () => assert.fail('the route never calls a function'), tables, writes };
}

function load(admin) {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:54321';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
  return loadSource('src/app/api/moderation/reports/route.ts', {
    'next/server': { NextResponse: { json } },
    '@supabase/supabase-js': { createClient: () => admin },
    '@sentry/nextjs': { captureException() {} },
  });
}
const get = (status = 'open', headers = { authorization: 'Bearer test' }) =>
  new Request(`http://localhost/api/moderation/reports?status=${status}`, { headers });
const post = (body, headers = { authorization: 'Bearer test' }) =>
  new Request('http://localhost/api/moderation/reports', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('only a signed-in moderator gets reports; everyone else is refused before anything is read or changed', async () => {
  // No token: the database is not even asked who the caller is.
  const untouched = { auth: { getUser: () => assert.fail('no token, no lookup') }, from: () => assert.fail('no token, no query') };
  assert.equal((await load(untouched).GET(get('open', {}))).status, 401);
  assert.equal((await load(untouched).POST(post({ reportId: R1, action: 'dismiss' }, {}))).status, 401);

  // A bad token.
  const signedOut = fakeAdmin(null);
  assert.equal((await load(signedOut).GET(get())).status, 401);

  // A signed-in user who is not a moderator, even with a valid request body.
  const outsider = fakeAdmin({ id: ALICE });
  const refused = await load(outsider).GET(get());
  assert.equal(refused.status, 403);
  assert.equal(refused.body.reports, undefined);
  assert.equal((await load(outsider).POST(post({ reportId: R1, action: 'remove' }))).status, 403);
  assert.deepEqual(outsider.writes, []);
  assert.equal(outsider.tables.community_posts.length, 1);
});

test('the list shows open reports with the reported text, names, and whether the item still exists', async () => {
  const admin = fakeAdmin({ id: MOD });
  const response = await load(admin).GET(get());
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.equal(response.body.openCount, 3);
  assert.deepEqual(response.body.reports.map((entry) => entry.id), [R1, R2, R3]);
  const [first, , aboutUser] = response.body.reports;
  assert.equal(first.snapshot, 'Buy now');
  assert.deepEqual(first.reporter, { id: ALICE, name: 'alice' });
  assert.deepEqual(first.reportedUser, { id: BOB, name: 'bob' });
  assert.equal(first.targetExists, true);
  assert.equal(first.openAgainstUser, 3);
  assert.equal(aboutUser.targetType, 'user');
  assert.equal(aboutUser.targetExists, true);
  // Internal ids of the reported item are not sent to the browser.
  assert.equal('target_id' in first, false);
  assert.equal('targetId' in first, false);

  const closed = await load(admin).GET(get('closed'));
  assert.deepEqual(closed.body.reports.map((entry) => [entry.id, entry.status, entry.resolutionNote]), [[R4, 'dismissed', 'not spam']]);
  assert.deepEqual(admin.writes, []);
});

test('malformed requests are client errors and change nothing', async () => {
  const admin = fakeAdmin({ id: MOD });
  const { POST } = load(admin);
  for (const body of ['{', 'null', '[]',
    { reportId: 'nope', action: 'dismiss' }, { reportId: [R1], action: 'dismiss' },
    { reportId: R1, action: 'delete_everything' }, { reportId: R1, action: 'toString' }, { reportId: R1 },
    { reportId: R1, action: 'dismiss', note: 5 }, { reportId: R1, action: 'dismiss', note: 'x'.repeat(1001) }]) {
    assert.equal((await POST(post(body))).status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await POST(post({ reportId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', action: 'dismiss' }))).status, 404);
  assert.deepEqual(admin.writes, []);
});

test('removing content deletes the item and closes every open report about it, and only those', async () => {
  const admin = fakeAdmin({ id: MOD });
  const response = await load(admin).POST(post({ reportId: R1, action: 'remove', note: '  advertising  ' }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true, closed: 2 });
  assert.equal(admin.tables.community_posts.length, 0);
  const byId = Object.fromEntries(admin.tables.content_reports.map((row) => [row.id, row]));
  for (const id of [R1, R2]) {
    assert.equal(byId[id].status, 'actioned');
    assert.equal(byId[id].resolved_by, MOD);
    assert.equal(byId[id].resolution_note, 'advertising');
    assert.match(byId[id].resolved_at, /^\d{4}-\d\d-\d\dT/);
  }
  assert.equal(byId[R3].status, 'open', 'a report about the user stays open');
  assert.equal(byId[R4].resolution_note, 'not spam', 'closed reports are not rewritten');
});

test('a report about a user has nothing to remove; handled and dismiss close one report, once', async () => {
  const admin = fakeAdmin({ id: MOD });
  const { POST } = load(admin);
  assert.equal((await POST(post({ reportId: R3, action: 'remove' }))).status, 400);
  assert.deepEqual(admin.writes, []);

  assert.equal((await POST(post({ reportId: R3, action: 'handled' }))).status, 200);
  assert.equal((await POST(post({ reportId: R1, action: 'dismiss' }))).status, 200);
  const byId = Object.fromEntries(admin.tables.content_reports.map((row) => [row.id, row]));
  assert.equal(byId[R3].status, 'actioned');
  assert.equal(byId[R1].status, 'dismissed');
  assert.equal(byId[R2].status, 'open', 'dismissing one report leaves the others about the same post open');
  assert.equal(admin.tables.community_posts.length, 1, 'nothing is deleted without "remove"');
  // Closed reports cannot be closed again or reopened through the route.
  assert.equal((await POST(post({ reportId: R1, action: 'remove' }))).status, 409);
  assert.equal((await POST(post({ reportId: R4, action: 'handled' }))).status, 409);
  assert.equal(admin.tables.community_posts.length, 1);
});

test('the shared rules map actions to statuses the database accepts', () => {
  const rules = loadSource('src/lib/moderation.ts');
  const migration = read('supabase/migrations/20261224020000_blocks_reports_content_limits.sql');
  const statuses = /content_reports_status_check CHECK \(status IN \(([^)]+)\)\)/.exec(migration)[1];
  for (const action of rules.MODERATION_ACTIONS) assert.ok(statuses.includes(`'${rules.statusAfter(action)}'`), action);
  assert.equal(rules.isModerationAction('constructor'), false);
  assert.equal(rules.canRemoveTarget('user'), false);
  assert.equal(rules.canRemoveTarget('constructor'), false);
  assert.deepEqual(Object.keys(rules.REMOVABLE_TARGET_TABLES).sort(), ['comment', 'message', 'post']);
});

test('the database lets a user see only their own moderator row and none of the new report columns', () => {
  const sql = read('supabase/migrations/20261225000000_moderators_and_report_resolution.sql');
  assert.match(sql, /ALTER TABLE public\.moderators ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.moderators FROM PUBLIC, anon, authenticated;/);
  assert.match(sql, /GRANT SELECT ON TABLE public\.moderators TO authenticated;/);
  assert.match(sql, /CREATE POLICY moderators_select_own ON public\.moderators FOR SELECT TO authenticated USING \(user_id = auth\.uid\(\)\);/);
  // No way to add oneself: no INSERT, UPDATE or DELETE for users, no function that grants the role.
  assert.doesNotMatch(sql, /GRANT (INSERT|UPDATE|DELETE|ALL)[^;]*TO (authenticated|anon)/);
  assert.doesNotMatch(sql, /CREATE (OR REPLACE )?FUNCTION/);
  // The report columns users may read are still the ones granted one by one before.
  assert.doesNotMatch(sql, /GRANT[^;]*content_reports/);
  assert.match(read('supabase/migrations/20261224020000_blocks_reports_content_limits.sql'),
    /GRANT SELECT \(id, reporter_id, target_type, target_id, reason, details, status, created_at\) ON TABLE public\.content_reports TO authenticated;/);
});

test('the page sits behind sign-in, the link is for moderators only, and the daily check prints no report data', () => {
  const { protectedPaths } = loadSource('src/lib/accessPolicy.ts');
  assert.ok(protectedPaths.includes('/settings'), '/settings/reports is covered by the /settings prefix');
  assert.ok(fs.existsSync('src/app/(app)/settings/reports/page.tsx'));
  const section = read('src/features/settings/PrivacySection.tsx');
  assert.match(section, /\{moderator && \([\s\S]*href="\/settings\/reports"/);
  const client = read('src/lib/supabase/moderation.ts');
  assert.match(client, /return !error && Boolean\(data\);/, 'a failed lookup hides the link');
  const page = read('src/app/(app)/settings/reports/page.tsx');
  assert.match(page, /This page is only available to moderators\./);
  assert.doesNotMatch(page, /dangerouslySetInnerHTML/, 'reported text is shown as text, never as HTML');
  assert.doesNotMatch(page, /window\.confirm|\bconfirm\(/);

  const workflow = read('.github/workflows/reports-check.yml');
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(workflow, /select exists \(select 1 from public\.content_reports where status = 'open'\)/);
  assert.doesNotMatch(workflow, /snapshot|details|reporter_id|count\(/);
  assert.match(workflow, /2> \/dev\/null/, 'a connection error cannot print the database address');
  assert.match(read('README.md'), /INSERT INTO public\.moderators \(user_id\)/);
});
