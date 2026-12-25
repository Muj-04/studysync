// Documents: a deleted PDF can be added again, two files may share a name,
// the tab "×" closes the tab instead of deleting the document, and controls
// that appear on hover are reachable.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSource } = require('./load-source.cjs');
global.crypto ??= require('node:crypto').webcrypto;

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const file = (bytes, name) => Object.assign(new Blob([bytes]), { name });

// ── a deleted document's id is never used again ────────────────────────────
function identity() {
  const state = { owner: 'owner-a', stored: new Map(), deleted: new Set(), recoveryOnly: new Set(), online: true, asked: [] };
  const client = {
    auth: { getUser: async () => ({ data: { user: { id: state.owner } } }) },
    from: (table) => ({ select: () => ({ eq: (column, owner) => ({ in: async (_, ids) => {
      assert.equal(table, 'document_tombstones'); assert.equal(column, 'user_id'); assert.equal(owner, state.owner);
      state.asked.push(ids);
      return state.online ? { data: ids.filter(id => state.deleted.has(id)).map(id => ({ document_id: id })), error: null } : { data: null, error: { message: 'Failed to fetch' } };
    } }) }) }),
  };
  const { identifyPdf } = loadSource('src/lib/documentIdentity.ts', {
    '@/lib/supabase/client': { createClient: () => client },
    '@/lib/pdfStore': {
      getAllStoredDocIds: async () => [...state.stored.keys()],
      getStoredPdf: async (id) => state.stored.get(id),
      savePdfBlob: async (id, blob, metadata) => state.stored.set(id, { blob, ...metadata }),
    },
    '@/lib/documentOutbox': { isDocumentRecoveryOnly: (owner, id) => owner === state.owner && state.recoveryOnly.has(id) },
  });
  return { state, identifyPdf };
}

test('the same PDF added again after its document was deleted becomes a new document', async () => {
  const { state, identifyPdf } = identity();
  const lecture = () => file('lecture bytes', 'lecture.pdf');
  const first = (await identifyPdf(lecture())).id;
  assert.equal((await identifyPdf(lecture())).id, first, 'the same file is the same document while it exists');
  assert.equal(state.asked.length, 2, 'one question to the account per file');

  state.deleted.add(first); // deleted from the account (on any device)
  const second = (await identifyPdf(lecture())).id;
  assert.notEqual(second, first, 'the deleted id would be refused by the server');
  assert.match(second, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal((await identifyPdf(lecture())).id, second, 'and it is the same new document on every device');

  // This device still holds the deleted document's file (kept for its recovery copy).
  state.stored.set(first, { blob: lecture(), filename: 'lecture.pdf' });
  assert.equal((await identifyPdf(lecture())).id, second, 'the stored copy does not bring the deleted id back');

  state.deleted.add(second);
  const third = (await identifyPdf(lecture())).id;
  assert.equal(new Set([first, second, third]).size, 3);

  // Another file is not affected.
  assert.notEqual((await identifyPdf(file('other bytes', 'lecture.pdf'))).id, third);
});

test('a re-added document can be reopened on another device, and unknown ids are still refused', async () => {
  const { state, identifyPdf } = identity();
  const lecture = () => file('lecture bytes', 'lecture.pdf');
  const first = (await identifyPdf(lecture())).id;
  state.deleted.add(first);
  const second = (await identifyPdf(lecture())).id;
  // On another device nothing is stored: the Library hands over the id and the user picks the file.
  assert.equal((await identifyPdf(lecture(), second)).id, second);
  assert.equal((await identifyPdf(lecture(), first)).id, first, 'registration reports the deletion, as before');
  await assert.rejects(identifyPdf(file('other bytes', 'lecture.pdf'), second), /Cannot verify/);
  await assert.rejects(identifyPdf(lecture(), 'some-older-random-id'), /Cannot verify/);
  state.owner = 'owner-b';
  await assert.rejects(identifyPdf(lecture(), second), /Cannot verify/, 'ids belong to one account');
});

test('offline, a deletion this device knows about still gives a fresh id; otherwise the usual one', async () => {
  const { state, identifyPdf } = identity();
  const lecture = () => file('lecture bytes', 'lecture.pdf');
  const first = (await identifyPdf(lecture())).id;
  state.online = false;
  assert.equal((await identifyPdf(lecture())).id, first, 'no answer from the account: nothing is assumed deleted');
  state.recoveryOnly.add(first); // deleted on this device a moment ago
  const second = (await identifyPdf(lecture())).id;
  assert.notEqual(second, first);
  state.online = true; state.deleted.add(first); state.recoveryOnly.clear();
  assert.equal((await identifyPdf(lecture())).id, second, 'the same id the account would have given');
});

test('older documents keep their random id until they are deleted', async () => {
  const { state, identifyPdf } = identity();
  state.stored.set('legacy-id', { blob: file('legacy bytes', 'old.pdf') });
  assert.equal((await identifyPdf(file('legacy bytes', 'renamed.pdf'))).id, 'legacy-id');
  state.deleted.add('legacy-id');
  const fresh = (await identifyPdf(file('legacy bytes', 'renamed.pdf'))).id;
  assert.notEqual(fresh, 'legacy-id');
  assert.equal((await identifyPdf(file('legacy bytes', 'renamed.pdf'), fresh)).id, fresh, 'the new id is derived from the file');
});

test('after very many deletions of one file the id is random rather than an error', async () => {
  const { state, identifyPdf } = identity();
  const lecture = () => file('lecture bytes', 'lecture.pdf');
  const seen = new Set();
  for (let i = 0; i < 16; i++) { const { id } = await identifyPdf(lecture()); assert.equal(seen.has(id), false); seen.add(id); state.deleted.add(id); }
  const last = (await identifyPdf(lecture())).id;
  assert.equal(seen.has(last), false);
  assert.match(last, /^[0-9a-f-]{36}$/);
});

// ── two files with the same name ───────────────────────────────────────────
function protocol(taken, constraint = true) {
  const values = new Map(); const rows = new Map(); const inserts = [];
  const client = { auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) }, from(table) {
    const filters = {}; let payload;
    const query = { select() { return this; }, eq(k, v) { filters[k] = v; return this; }, insert(data) { payload = data; return this; },
      async maybeSingle() { return { data: table === 'document_tombstones' ? null : rows.get(filters.id) ?? null, error: null }; },
      then(resolve) {
        if (!payload) return Promise.resolve({ error: null }).then(resolve);
        inserts.push(payload.name);
        if (constraint && taken.has(payload.name)) {
          return Promise.resolve({ error: { code: '23505', message: 'duplicate key value violates unique constraint "documents_user_id_name_key"' } }).then(resolve);
        }
        rows.set(payload.id, payload); taken.add(payload.name);
        return Promise.resolve({ error: null }).then(resolve);
      } };
    return query;
  } };
  const previous = global.localStorage;
  global.localStorage = { get length() { return values.size; }, key: i => [...values.keys()][i] ?? null, getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  const api = loadSource('src/lib/supabase/documentProtocol.ts', { './client': { createClient: () => client } });
  return { api, rows, inserts, restore: () => { global.localStorage = previous; } };
}

test('a second file with the same name registers (as "name (2)" while the old rule is still in the database)', async () => {
  const f = protocol(new Set(['lecture', 'lecture (2)']));
  try {
    const generation = await f.api.registerDocument('owner', { id: 'second-file', name: 'lecture', type: 'pdf' });
    assert.deepEqual(f.inserts, ['lecture', 'lecture (2)', 'lecture (3)']);
    assert.equal(f.rows.get('second-file').name, 'lecture (3)');
    assert.equal(f.rows.get('second-file').generation, generation);
    assert.equal(await f.api.registerDocument('owner', { id: 'second-file', name: 'lecture', type: 'pdf' }), generation, 'opening it again changes nothing');
    assert.equal(f.inserts.length, 3);
  } finally { f.restore(); }
});

test('with the rule removed, the second file keeps its own name', async () => {
  const f = protocol(new Set(['lecture']), false);
  try {
    await f.api.registerDocument('owner', { id: 'second-file', name: 'lecture', type: 'pdf' });
    assert.deepEqual(f.inserts, ['lecture']);
  } finally { f.restore(); }
});

test('other registration errors are still reported, not retried', async () => {
  const values = new Map(); let attempts = 0;
  const client = { auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) }, from() {
    let payload;
    const query = { select() { return this; }, eq() { return this; }, insert(data) { payload = data; return this; },
      async maybeSingle() { return { data: null, error: null }; },
      then(resolve) { if (payload) attempts += 1; return Promise.resolve({ error: payload ? { code: 'PDQ01', message: 'Document limit reached' } : null }).then(resolve); } };
    return query;
  } };
  const previous = global.localStorage;
  global.localStorage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  try {
    const api = loadSource('src/lib/supabase/documentProtocol.ts', { './client': { createClient: () => client } });
    await assert.rejects(api.registerDocument('owner', { id: 'doc', name: 'lecture', type: 'pdf' }), { code: 'PDQ01' });
    assert.equal(attempts, 1);
  } finally { global.localStorage = previous; }
});

test('the migration removes the unique rule on names and nothing else', () => {
  const sql = read('supabase/migrations/20261224000000_documents_allow_same_name.sql');
  const statements = sql.split('\n').filter(line => line.trim() && !line.trim().startsWith('--'));
  assert.deepEqual(statements, ['ALTER TABLE public.documents DROP CONSTRAINT IF EXISTS documents_user_id_name_key;']);
  const baseline = read('supabase/migrations/20261128000000_baseline_schema.sql');
  assert.match(baseline, /ADD CONSTRAINT documents_user_id_name_key UNIQUE \(user_id, name\)/, 'the rule being removed exists');
  assert.match(baseline, /CREATE INDEX documents_owner_quota_idx ON public\.documents USING btree \(user_id\)/, 'an index on user_id remains');
});

// ── closing a tab ──────────────────────────────────────────────────────────
test('closed tabs are remembered until the document is opened again', () => {
  const values = {};
  const tabs = loadSource('src/lib/closedTabs.ts', { '@/lib/storage': {
    storageGet: key => (key in values ? JSON.parse(values[key]) : null), storageSet: (key, value) => { values[key] = JSON.stringify(value); return true; } } });
  assert.deepEqual([...tabs.closedTabIds()], []);
  tabs.markTabClosed('a'); tabs.markTabClosed('b'); tabs.markTabClosed('a');
  assert.deepEqual([...tabs.closedTabIds()], ['b', 'a']);
  tabs.markTabOpen('b'); tabs.markTabOpen('never closed');
  assert.deepEqual([...tabs.closedTabIds()], ['a']);
  assert.deepEqual(Object.keys(values), ['studysync_closed_tabs'], 'a studysync_ key: cleared at sign-out with the rest');
  for (let i = 0; i < 400; i++) tabs.markTabClosed(`doc-${i}`);
  assert.equal(tabs.closedTabIds().size, 300, 'the list does not grow without limit');
  assert.equal(tabs.closedTabIds().has('doc-399'), true);
  values.studysync_closed_tabs = '{"not":"a list"}';
  assert.deepEqual([...tabs.closedTabIds()], [], 'damaged storage is read as "nothing closed"');
});

test('the tab "×" closes the tab; deleting stays behind the confirmation dialog', () => {
  const workspace = read('src/app/(app)/workspace/page.tsx');
  const close = workspace.match(/const handleCloseDocumentTab = useCallback\(\(docId: string\) => \{([\s\S]*?)\n  \}, \[/);
  assert.ok(close, 'the close handler exists');
  assert.match(close[1], /markTabClosed\(docId\);\s+removeDocument\(docId, true\);/, 'the file is kept');
  assert.doesNotMatch(close[1], /deleteDocument|executeRemoveDocument|setConfirmRemoveDocId|clearAllDrawings/, 'nothing is deleted');
  assert.match(workspace, /<DocTabsBar[\s\S]{0,200}onRemove=\{handleCloseDocumentTab\}/);
  assert.match(workspace, /onRemoveDocument=\{handleRemoveDocument\}/, 'the sidebar still asks before deleting');
  assert.match(workspace, /const handleRemoveDocument = useCallback\(\(docId: string\) => \{\s+setConfirmRemoveDocId\(docId\);/);
  // A document chosen in the Library opens even if its tab was closed.
  assert.match(workspace, /if \(pendingOpenRef\.current\) markTabOpen\(pendingOpenRef\.current\);/);

  const hook = read('src/hooks/usePDF.ts');
  assert.match(hook, /const closed = closedTabIds\(\);[\s\S]{0,200}if \(closed\.has\(docId\)\) continue;/, 'closed tabs are not restored on the next visit');
  assert.match(hook, /const isRestored = hasStoredDataForDoc\(id\);\s+\/\/[^\n]*\n\s+markTabOpen\(id\);/, 'adding the file again opens the tab again');
  assert.match(read('src/components/DocTabsBar.tsx'), /aria-label=\{`Close \$\{doc\.name\}`\}/);
});

// ── controls that appear on hover ──────────────────────────────────────────
test('hover-revealed controls are not hidden by an inline opacity, and show on touch and keyboard focus', () => {
  // An element that uses the class pair must not also set opacity inline: the inline value wins over the hover rule.
  const sources = ['src/components/DocTabsBar.tsx', 'src/app/(app)/library/page.tsx', 'src/components/NotesTabContent.tsx', 'src/components/SidebarThumbnails.tsx'];
  let checked = 0;
  for (const source of sources) {
    const text = read(source);
    for (const match of text.matchAll(/group-hover:opacity-100/g)) {
      // The opening tag this class belongs to.
      const start = text.lastIndexOf('<', match.index);
      let depth = 0, end = start;
      for (let i = start; i < text.length; i++) {
        if (text[i] === '{') depth += 1; else if (text[i] === '}') depth -= 1;
        else if (text[i] === '>' && depth === 0 && text[i - 1] !== '=') { end = i; break; }
      }
      const tag = text.slice(start, end);
      assert.doesNotMatch(tag, /\bopacity:\s*(0\b|[^,}]*\?\s*1\s*:\s*0)/, `${source}: inline opacity next to group-hover:opacity-100`);
      checked += 1;
    }
  }
  assert.ok(checked >= 6, `expected to check the hover controls, checked ${checked}`);
  const css = read('src/app/globals.css');
  assert.match(css, /@media \(hover: none\) \{ \.opacity-0\.group-hover\\:opacity-100 \{ opacity: 1; \} \}/);
  assert.match(css, /\.opacity-0\.group-hover\\:opacity-100:focus-visible \{ opacity: 1; \}/);
});
