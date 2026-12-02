const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./load-source.cjs');

const MIGRATION = 'supabase/migrations/20261202000000_dashboard_summary.sql';

function load({ rpcReply, counts = {} }) {
  const calls = { rpc: [], selects: [] };
  const query = (table) => {
    const state = { table, filters: {}, head: false };
    const q = {
      select(_cols, opts) { state.head = Boolean(opts?.head); calls.selects.push(state); return q; },
      eq(field, value) { state.filters[field] = value; return q; },
      order() { return q; },
      limit() { return q; },
      then(resolve, reject) {
        const key = state.filters.document_id ? `${table}:${state.filters.document_id}` : table;
        const reply = state.head ? { count: counts[key] ?? 0, data: null, error: null }
          : { data: table === 'documents' ? [{ id: 'doc-a', name: 'A' }] : [], error: null };
        return Promise.resolve(reply).then(resolve, reject);
      },
    };
    return q;
  };
  const api = loadSource('src/lib/supabase/studyActivity.ts', {
    './dbShared': { userId: async () => 'owner', sb: () => ({
      rpc: async (name, args) => { calls.rpc.push({ name, args }); return rpcReply; },
      from: query,
    }) },
    './documentProtocol': { requireDocumentGeneration: async () => 'g', assertDocumentOwner: async () => {} },
    '@/lib/persistence/documentQueue': { enqueueDocumentWrite: (fn) => fn() },
  });
  return { api, calls };
}

test('dashboard totals come from the database summary, not from counting fetched rows', async () => {
  const { api, calls } = load({ rpcReply: { error: null, data: {
    total_documents: 1500, total_voice: 3, total_text: 4, total_bookmarks: 1200, total_drawings: 1100,
    docs: [{ id: 'doc-a', name: 'Lecture', voice: 1, text: 2, bookmark: 1200, drawing: 0 }],
    recent_bookmarks: [{ id: 'b1', document_id: 'doc-a', virtual_index: 4, label: 'Page 5', doc_name: 'Lecture' }],
  } } });
  const data = await api.fetchDashboardData();
  assert.equal(calls.rpc[0].name, 'dashboard_summary');
  assert.equal(calls.selects.length, 0, 'no rows are fetched to count');
  assert.equal(data.totalDocuments, 1500);
  assert.equal(data.totalBookmarks, 1200);
  assert.equal(data.totalDrawings, 1100);
  assert.deepEqual(data.docs[0], { id: 'doc-a', name: 'Lecture', voiceNoteCount: 1, textNoteCount: 2, bookmarkCount: 1200, drawingCount: 0 });
  assert.equal(data.recentBookmarks[0].docName, 'Lecture');
});

test('without the migration the dashboard falls back to head-only count queries', async () => {
  const { api, calls } = load({
    rpcReply: { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.dashboard_summary' } },
    counts: { documents: 1500, bookmarks: 1234, drawings: 1100, 'bookmarks:doc-a': 1234 },
  });
  const data = await api.fetchDashboardData();
  assert.equal(data.totalDocuments, 1500);
  assert.equal(data.totalBookmarks, 1234);
  assert.equal(data.docs[0].bookmarkCount, 1234);
  const rowReads = calls.selects.filter((s) => !s.head).map((s) => s.table).sort();
  assert.deepEqual(rowReads, ['bookmarks', 'documents'], 'only the short recent lists read rows');
});

test('the dashboard summary function is caller-scoped and closed to anonymous users', () => {
  const sql = fs.readFileSync(MIGRATION, 'utf8');
  assert.match(sql, /SECURITY INVOKER/);
  assert.match(sql, /SET search_path = ''/);
  assert.match(sql, /auth\.uid\(\)/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.dashboard_summary\(integer, integer\) FROM PUBLIC, anon/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.dashboard_summary\(integer, integer\) TO authenticated/);
  assert.doesNotMatch(sql, /SECURITY DEFINER/);
});
