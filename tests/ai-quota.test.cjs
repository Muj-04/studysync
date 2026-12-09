const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

test('only one request gets the final quota slot and failed requests refund once', async () => {
  const db = new PGlite();
  const uid = '11111111-1111-4111-8111-111111111111';
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES('${uid}');
    CREATE TABLE ai_usage(user_id uuid,month text,count integer,PRIMARY KEY(user_id,month));
    INSERT INTO ai_usage VALUES('${uid}','2026-10',14);`);
  await db.exec(fs.readFileSync('supabase/migrations_archive/20261004120000_reserve_ai_quota.sql','utf8'));
  try {
    const reserve = () => db.query('SELECT reserve_ai_request($1,$2,$3) id',[uid,'2026-10',15]);
    const results = await Promise.all([reserve(),reserve()]);
    const ids = results.map(r => r.rows[0].id).filter(Boolean);
    assert.equal(ids.length,1);
    assert.equal((await db.query('SELECT count FROM ai_usage')).rows[0].count,15);
    await db.query('SELECT refund_ai_request($1)',ids);
    await db.query('SELECT refund_ai_request($1)',ids);
    assert.equal((await db.query('SELECT count FROM ai_usage')).rows[0].count,14);
    assert.ok((await reserve()).rows[0].id);
    await db.exec('SET ROLE authenticated');
    await assert.rejects(reserve(), /permission denied/);
  } finally { await db.close(); }
});


const { loadSource } = require('./load-source.cjs');

test('refund retries transient errors and rejects exhausted attempts', async () => {
  const { refundAiRequest, completeAiRequest } = loadSource('src/lib/aiQuota.ts');
  let calls = 0;
  await refundAiRequest({ rpc: async () => ({ error: ++calls < 3 ? { message: 'offline' } : null }) }, 'reservation');
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(refundAiRequest({ rpc: async () => { calls++; throw Error('offline'); } }, 'reservation'), /offline/);
  assert.equal(calls, 3);
  await assert.rejects(completeAiRequest({ rpc: async () => ({ data: false, error: null }) }, 'expired'), /expired/);
});

test('expired pending reservations recover quota after a process crash, but completed and legacy requests stay charged', async () => {
  const db = new PGlite();
  const uid = '11111111-1111-4111-8111-111111111111';
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    INSERT INTO auth.users VALUES('${uid}');
    CREATE TABLE ai_usage(user_id uuid,month text,count integer,PRIMARY KEY(user_id,month));`);
  await db.exec(fs.readFileSync('supabase/migrations_archive/20261004120000_reserve_ai_quota.sql','utf8'));
  const legacy = (await db.query('SELECT reserve_ai_request($1,$2,$3) id',[uid,'2026-10',3])).rows[0].id;
  await db.exec(fs.readFileSync('supabase/migrations_archive/20261007090000_ai_quota_recovery.sql','utf8'));
  const reserve = async () => (await db.query('SELECT reserve_ai_request_v2($1,$2,$3) id',[uid,'2026-10',3])).rows[0].id;
  const count = async () => (await db.query('SELECT count FROM ai_usage')).rows[0].count;
  try {
    const completed = await reserve();
    assert.equal((await db.query('SELECT complete_ai_request($1) ok',[completed])).rows[0].ok,true);
    assert.equal((await db.query('SELECT complete_ai_request($1) ok',[completed])).rows[0].ok,true);
    await db.query('SELECT refund_ai_request($1)',[completed]);
    const abandoned = await reserve();
    assert.equal(await reserve(),null);
    // Crash/outage: no refund RPC ever reaches PostgreSQL. Expiry persists in the DB.
    await db.exec("UPDATE ai_request_reservations SET expires_at=now()-interval '1 minute'");
    const replacement = await reserve();
    assert.ok(replacement);
    assert.equal(await count(),3);
    assert.equal((await db.query('SELECT complete_ai_request($1) ok',[abandoned])).rows[0].ok,false);
    await db.query('SELECT refund_ai_request($1)',[abandoned]);
    assert.equal(await count(),3);
    const retained = (await db.query('SELECT id FROM ai_request_reservations')).rows.map(row => row.id);
    assert.ok(retained.includes(legacy)); assert.ok(retained.includes(completed));
    // Failed reconciliation rolls back; a later invocation can retry the same token.
    await db.query("UPDATE ai_request_reservations SET expires_at=now()-interval '1 minute' WHERE id=$1",[replacement]);
    await db.exec("CREATE FUNCTION reject_usage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'outage'; END; $$; CREATE TRIGGER reject_usage BEFORE UPDATE ON ai_usage FOR EACH ROW EXECUTE FUNCTION reject_usage();");
    await assert.rejects(db.query('SELECT reconcile_ai_requests($1)',[uid]), /outage/);
    assert.equal((await db.query('SELECT count(*)::int n FROM ai_request_reservations WHERE id=$1',[replacement])).rows[0].n,1);
    await db.exec('DROP TRIGGER reject_usage ON ai_usage');
    assert.equal((await db.query('SELECT reconcile_ai_requests($1) n',[uid])).rows[0].n,1);
    assert.equal((await db.query('SELECT reconcile_ai_requests($1) n',[uid])).rows[0].n,0);
    assert.equal(await count(),2);
    const expired = await reserve();
    await db.query("UPDATE ai_request_reservations SET expires_at=now()-interval '1 minute' WHERE id=$1",[expired]);
    assert.equal((await db.query('SELECT complete_ai_request($1) ok',[expired])).rows[0].ok,false);
    await db.exec('SET ROLE authenticated');
    await assert.rejects(reserve(), /permission denied/);
    await assert.rejects(db.query('SELECT reconcile_ai_requests($1)',[uid]), /permission denied/);
    await assert.rejects(db.query('SELECT complete_ai_request($1)',[completed]), /permission denied/);
  } finally { await db.close(); }
});


test('AI route finalizes successful results and attempts refunds for provider failures', async () => {
  const oldKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-only';
  const operations = [];
  const sent = [];
  let providerFails = false;
  let replyContent = [{ type: 'text', text: 'answer' }];
  let quotaReply = { reservation: 'reservation', limit: null, daily_limit: 40, monthly_limit: 300 };
  let profile = { plan: 'premium' };
  const rateChecks = []; let rateAllowed = true;
  const admin = {
    auth: { getUser: async () => ({ data: { user: { id: 'user' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: profile }) }) }) }),
    rpc: async (name, args) => {
      if (name === 'hit_rate_limit') { rateChecks.push(args.p_key); return { data: rateAllowed, error: null }; }
      operations.push(name);
      if (name === 'reserve_ai_request_v3') {
        assert.deepEqual(Object.keys(args).sort(), ['p_month', 'p_user_id'], 'limits come from the database, not the client');
        return { data: quotaReply, error: null };
      }
      return { data: true, error: null };
    },
  };
  const { POST } = loadSource('src/app/api/ai/route.ts', {
    '@supabase/supabase-js': { createClient: () => admin },
    'next/server': { NextResponse: { json: (body, options) => ({ body, status: options?.status ?? 200 }) } },
    '@sentry/nextjs': { captureException: () => {} },
    '@anthropic-ai/sdk': { default: class {
      messages = { create: async (params) => { sent.push(params); if (providerFails) throw Error('provider unavailable'); return { content: replyContent, stop_reason: 'end_turn' }; } };
    } },
  });
  const request = () => new Request('http://localhost/api/ai', { method: 'POST', headers: { authorization: 'Bearer test' }, body: JSON.stringify({ action: 'summary', text: 'text' }) });
  try {
    assert.equal((await POST(request())).status,200);
    assert.deepEqual(operations,['reserve_ai_request_v3','complete_ai_request']);
    assert.deepEqual(rateChecks, ['ai:ip:unknown', 'ai:user:user'], 'per-IP then per-account limits are checked in the database');
    // Over the shared limit: 429 before any quota or provider call.
    operations.length = 0; rateAllowed = false;
    const sentBefore = sent.length;
    const limited = await POST(request());
    assert.equal(limited.status, 429);
    assert.match(limited.body.error, /Rate limit exceeded/);
    assert.deepEqual(operations, []); assert.equal(sent.length, sentBefore, 'no provider call');
    rateAllowed = true; operations.length = 0;
    assert.match(sent[0].system, /study assistant/, 'every request carries the study-focused system prompt');
    assert.equal(sent[0].model, 'claude-haiku-5-5');
    assert.match(sent[0].system, /decline/);
    operations.length = 0; providerFails = true;
    assert.equal((await POST(request())).status,500);
    assert.deepEqual(operations,['reserve_ai_request_v3','refund_ai_request']);

    // Limits: no provider call, 429 with a message naming the limit that was hit.
    operations.length = 0; sent.length = 0; providerFails = false;
    quotaReply = { reservation: null, limit: 'daily', daily_limit: 40, monthly_limit: 300 };
    let res = await POST(request());
    assert.equal(res.status, 429);
    assert.match(res.body.error, /Daily AI limit reached \(40\/40 today on the Premium plan\)/);
    assert.match(res.body.error, /100 requests\/day/);
    quotaReply = { reservation: null, limit: 'monthly', daily_limit: 40, monthly_limit: 300 };
    res = await POST(request());
    assert.equal(res.status, 429);
    assert.match(res.body.error, /Monthly AI limit reached \(300\/300/);
    assert.equal(sent.length, 0, 'the provider is never called once a limit is hit');
    assert.deepEqual(operations, ['reserve_ai_request_v3', 'reserve_ai_request_v3']);

    // Free plan: 3 requests a month. Within them it works like any plan.
    operations.length = 0; sent.length = 0;
    profile = { plan: 'free', is_vip: false };
    quotaReply = { reservation: 'reservation', limit: null, daily_limit: 3, monthly_limit: 3 };
    assert.equal((await POST(request())).status, 200);
    // Used up: 429 with the upgrade code, no provider call.
    operations.length = 0; sent.length = 0;
    quotaReply = { reservation: null, limit: 'monthly', daily_limit: 3, monthly_limit: 3 };
    res = await POST(request());
    assert.equal(res.status, 429);
    assert.equal(res.body.code, 'AI_UPGRADE_REQUIRED');
    assert.match(res.body.error, /3 free AI requests/);
    assert.equal(sent.length, 0);

    // The answer can come after another block (e.g. thinking): it is still returned.
    profile = { plan: 'premium' };
    quotaReply = { reservation: 'reservation', limit: null, daily_limit: 40, monthly_limit: 300 };
    operations.length = 0;
    replyContent = [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'first ' }, { type: 'text', text: 'second' }];
    res = await POST(request());
    assert.equal(res.status, 200);
    assert.equal(res.body.result, 'first second');
    assert.deepEqual(operations, ['reserve_ai_request_v3', 'complete_ai_request']);

    // No text at all: the request is refunded and the client gets a clear error, not an empty reply.
    operations.length = 0;
    replyContent = [{ type: 'thinking', thinking: '...' }];
    const oldError = console.error; console.error = () => {};
    try { res = await POST(request()); } finally { console.error = oldError; }
    assert.equal(res.status, 502);
    assert.equal(res.body.code, 'AI_EMPTY_ANSWER');
    assert.match(res.body.error, /wasn't counted/);
    assert.deepEqual(operations, ['reserve_ai_request_v3', 'refund_ai_request']);
    replyContent = [{ type: 'text', text: 'answer' }];
  } finally {
    if (oldKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = oldKey;
  }
});

test('rate limit falls back to a memory counter when the database check is unavailable', async () => {
  const { rateLimitAllowed } = loadSource('src/lib/server/rateLimit.ts');
  const broken = { rpc: async () => ({ data: null, error: { message: 'function does not exist' } }) };
  const old = console.warn; console.warn = () => {};
  try {
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await rateLimitAllowed(broken, 'k', 3, 60));
    assert.deepEqual(results, [true, true, true, false]);
  } finally { console.warn = old; }
  const db = { rpc: async (fn, args) => { assert.equal(fn, 'hit_rate_limit'); assert.deepEqual(args, { p_key: 'x', p_limit: 5, p_window_seconds: 60 }); return { data: false, error: null }; } };
  assert.equal(await rateLimitAllowed(db, 'x', 5, 60), false, 'the database answer wins');
});
