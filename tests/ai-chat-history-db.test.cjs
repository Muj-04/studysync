// AI chat history: one conversation per document, latest 10 messages kept,
// each user sees and writes only their own. Runs on a fresh database built
// from supabase/migrations, acting as real users.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');
const { migratedDb, makeUser, asUser, rejects } = require('./helpers/migrated-db.cjs');

let db;
test.before(async () => { db = await migratedDb(); });
test.after(async () => { await db?.close(); });

const newDoc = (tx, owner, id) => tx.query(
  `INSERT INTO public.documents (id, user_id, name, type, generation) VALUES ($1, $2, $1, 'pdf', gen_random_uuid())`, [id, owner]);
const say = (tx, owner, doc, content, role = 'user') => tx.query(
  `INSERT INTO public.ai_chat_messages (user_id, document_id, role, content) VALUES ($1, $2, $3, $4)`, [owner, doc, role, content]);

test('only the latest 10 messages of a document are kept; other documents are untouched', async () => {
  const user = await makeUser(db, { plan: 'premium' });
  const { kept, other } = await asUser(db, user, async (tx) => {
    await newDoc(tx, user, 'doc-a'); await newDoc(tx, user, 'doc-b');
    await say(tx, user, 'doc-b', 'b1');
    for (let i = 1; i <= 13; i++) await say(tx, user, 'doc-a', `a${i}`, i % 2 ? 'user' : 'ai');
    const kept = (await tx.query(`SELECT content FROM public.ai_chat_messages WHERE document_id = 'doc-a' ORDER BY seq`)).rows.map((r) => r.content);
    const other = (await tx.query(`SELECT content FROM public.ai_chat_messages WHERE document_id = 'doc-b'`)).rows.map((r) => r.content);
    return { kept, other };
  });
  assert.deepEqual(kept, ['a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'a10', 'a11', 'a12', 'a13']);
  assert.deepEqual(other, ['b1']);
});

test("a user can't read, add to, change or delete another user's chat", async () => {
  const owner = await makeUser(db, { plan: 'premium' });
  const other = await makeUser(db, { plan: 'premium' });
  await asUser(db, owner, async (tx) => { await newDoc(tx, owner, 'private-doc'); await say(tx, owner, 'private-doc', 'secret'); });
  const seen = await asUser(db, other, (tx) => tx.query('SELECT * FROM public.ai_chat_messages'));
  assert.equal(seen.rows.length, 0);
  await rejects(asUser(db, other, (tx) => say(tx, other, 'private-doc', 'x')));
  await rejects(asUser(db, other, (tx) => say(tx, owner, 'private-doc', 'x')));
  const changed = await asUser(db, other, (tx) => tx.query(`DELETE FROM public.ai_chat_messages WHERE document_id = 'private-doc'`));
  assert.equal(changed.affectedRows ?? 0, 0);
  await rejects(asUser(db, owner, (tx) => tx.query(`UPDATE public.ai_chat_messages SET content = 'edited'`)));
  const still = await asUser(db, owner, (tx) => tx.query(`SELECT content FROM public.ai_chat_messages WHERE document_id = 'private-doc'`));
  assert.deepEqual(still.rows.map((r) => r.content), ['secret']);
});

test('deleting the document deletes its chat; empty and oversized messages are refused', async () => {
  const user = await makeUser(db, { plan: 'premium' });
  await asUser(db, user, async (tx) => { await newDoc(tx, user, 'gone-doc'); await say(tx, user, 'gone-doc', 'hello'); });
  await rejects(asUser(db, user, (tx) => say(tx, user, 'gone-doc', '')));
  await rejects(asUser(db, user, (tx) => say(tx, user, 'gone-doc', 'x'.repeat(20001))));
  await asUser(db, user, (tx) => tx.query(`DELETE FROM public.documents WHERE id = 'gone-doc'`));
  const left = await db.query(`SELECT count(*)::int AS n FROM public.ai_chat_messages WHERE document_id = 'gone-doc'`);
  assert.equal(left.rows[0].n, 0);
});

test('the client keeps the same 10 latest messages as the database', () => {
  const { latestAiChatMessages, AI_CHAT_HISTORY_LIMIT } = loadSource('src/lib/supabase/aiChat.ts', { '@/lib/supabase/client': { createClient: () => ({}) } });
  assert.equal(AI_CHAT_HISTORY_LIMIT, 10);
  const all = Array.from({ length: 13 }, (_, i) => i + 1);
  assert.deepEqual(latestAiChatMessages(all), [4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.deepEqual(latestAiChatMessages([1, 2]), [1, 2]);
});
