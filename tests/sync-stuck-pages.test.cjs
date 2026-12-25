// A page edited before its cloud version was known used to be queued as
// "blocked" and could never be sent again from that device: after a reload
// with an unconfirmed save, or after drawing while the document was loading.
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');
const { createHookHarness } = require('./hook-harness.cjs');

const KEYS = loadSource('src/lib/storage.ts').KEYS;
const { serializeDrawing, drawingExtends } = loadSource('src/lib/vectorDrawing.ts');
const stroke = (x) => ({ tool: 'pen', penType: 'normal', color: '#111111', size: 2, w: 800, h: 1000, pts: [x, 10, x + 20, 40] });
const ink = (...xs) => serializeDrawing({ v: 1, strokes: xs.map(stroke) });
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };

// ── outbox: resolveEditedDocumentScope ─────────────────────────────────────
function outbox(data = new Map()) {
  return { data, ...loadSource('src/lib/documentOutbox.ts', { '@/lib/storage': {
    storageKeys: prefix => [...data.keys()].filter(k => k.startsWith(prefix)), storageRemove: k => data.delete(k),
    storageGet: k => structuredClone(data.get(k) ?? null), storageSet: (k, v) => { data.set(k, structuredClone(v)); return true; },
  } }) };
}
const scope = { ownerId: 'A', documentId: 'doc', generation: 'gen', collection: 'drawings', pageKey: '1' };
const read = (f, revisions) => {
  f.observeDocumentCollectionSnapshot(scope, revisions);
  for (const [pageKey, revision] of Object.entries(revisions)) f.observeDocumentCollection({ ...scope, pageKey }, revision);
};

test('a page carried over unsynced is unblocked once a read shows its edits build on the cloud copy', async () => {
  const f = outbox();
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1'); // marker from the earlier page load
  read(f, { 1: 4 });
  const stuck = f.stageDocumentWrite(scope, [{ canvas_data: 'older' }]);
  assert.equal(stuck.status, 'blocked', 'this is the state that used to last forever');
  await f.retryDocumentWrites('A', async () => { throw Error('must not be sent'); }, async () => 'A');
  assert.equal(f.listDocumentWrites('A')[0].status, 'blocked');

  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'derived'), 'resend');
  assert.deepEqual(f.listDocumentWrites('A'), [], 'the blocked write is replaced by the save that follows');
  const next = f.stageDocumentWrite(scope, [{ canvas_data: 'current' }]);
  assert.equal(next.status, 'pending'); assert.equal(next.expectedRevision, 4);
  const sent = [];
  await f.retryDocumentWrites('A', async entry => { sent.push(entry.expectedRevision); return 5; }, async () => 'A');
  assert.deepEqual(sent, [4]);
  assert.equal(f.stageDocumentWrite(scope, [{ canvas_data: 'later' }]).expectedRevision, 5);
});

test('identical content settles the page and lets later reads refresh it', () => {
  const f = outbox();
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  read(f, { 1: 4 });
  f.stageDocumentWrite(scope, [{ canvas_data: 'same as cloud' }]);
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'same'), 'settled');
  assert.deepEqual(f.listDocumentWrites('A'), []);
  read(f, { 1: 9 }); // no longer "edited": a newer cloud version is adopted
  assert.equal(f.stageDocumentWrite(scope, [{ canvas_data: 'edit' }]).expectedRevision, 9);
});

test('content that differs from the cloud is never sent: it becomes a conflict the user can act on', async () => {
  const f = outbox();
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  read(f, { 1: 7 });
  f.stageDocumentWrite(scope, [{ canvas_data: 'mine' }]);
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'differs'), 'conflict');
  const [kept] = f.listDocumentWrites('A');
  assert.equal(kept.status, 'conflict'); assert.equal(kept.expectedRevision, null);
  assert.deepEqual(kept.rows, [{ canvas_data: 'mine' }], 'kept for the recovery panel');
  // A later edit of the same page needs the panel too, instead of "blocked" for good.
  f.stageDocumentWrite(scope, [{ canvas_data: 'mine, more' }]);
  const sent = [];
  await f.retryDocumentWrites('A', async entry => { sent.push(entry); return 8; }, async () => 'A');
  assert.equal(sent.length, 0);
  assert.deepEqual(f.listDocumentWrites('A').map(entry => entry.status), ['conflict', 'conflict']);
});

test('a cloud scope that was never written takes any local content', () => {
  const f = outbox();
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  read(f, {});
  f.stageDocumentWrite(scope, [{ canvas_data: 'never uploaded' }]);
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'absent'), 'resend');
  assert.equal(f.stageDocumentWrite(scope, [{ canvas_data: 'never uploaded' }]).expectedRevision, 0);
});

test('cloud content without a revision (rows older than revision tracking) is not replaced', () => {
  const f = outbox();
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  read(f, {}); // the read returned rows for the page, but no revision for it
  f.stageDocumentWrite(scope, [{ canvas_data: 'mine' }]);
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'differs'), 'conflict');
  assert.equal(f.listDocumentWrites('A')[0].status, 'conflict');
});

test('a page removed on another device after it was synced is not uploaded again as new', () => {
  const f = outbox();
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  read(f, { 1: 5 }); // written before, no rows now
  f.stageDocumentWrite(scope, [{ canvas_data: 'mine' }]);
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'absent'), 'conflict');
});

test('the resolver waits for a queued save and for the first read, and leaves healthy pages alone', () => {
  const f = outbox();
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'derived'), 'waiting', 'nothing read yet');
  // An earlier page load left a save with its own revision in the queue.
  const earlier = outbox(f.data); earlier.observeDocumentCollection(scope, 3); earlier.stageDocumentWrite(scope, [{ canvas_data: 'queued' }]);
  read(f, { 1: 3 });
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'differs'), 'waiting', 'the queued save goes first');
  assert.equal(f.listDocumentWrites('A')[0].status, 'pending');

  const healthy = outbox();
  read(healthy, { 1: 3 });
  healthy.markDocumentCollectionEdited('A', 'doc', 'drawings', '1'); // edited after the read: has revision 3
  assert.equal(healthy.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'differs'), 'clean');
  assert.equal(healthy.stageDocumentWrite(scope, [{ canvas_data: 'edit' }]).expectedRevision, 3);
});

test('a page removed on another device stays out of reach of automatic saves', () => {
  const f = outbox();
  f.withholdDocumentCollection('A', 'doc', 'drawings', '1'); // cached here, not admitted by the read
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  read(f, { 1: 6 });
  f.stageDocumentWrite(scope, [{ canvas_data: 'stale' }]);
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'derived'), 'conflict');
  assert.equal(f.listDocumentWrites('A')[0].status, 'conflict');
});

test('drawingExtends is true only when nothing in the cloud copy would be lost', () => {
  assert.equal(drawingExtends(ink(1, 2, 3), ink(1, 2)), true, 'strokes added on top');
  assert.equal(drawingExtends(ink(1, 2), ink(1, 2)), true);
  assert.equal(drawingExtends(ink(1), ink(1, 2)), false, 'the cloud has a stroke this copy lacks');
  assert.equal(drawingExtends(ink(1, 9), ink(1, 2)), false, 'different strokes');
  assert.equal(drawingExtends(ink(1), ''), false, 'an empty cloud page is decided by its revision, not here');
  assert.equal(drawingExtends('', ink(1)), false);
  assert.equal(drawingExtends('data:image/png;base64,AAA', 'data:image/png;base64,BBB'), false, 'older PNG drawings cannot be compared');
  const base = 'data:image/png;base64,AAA';
  assert.equal(drawingExtends(JSON.stringify({ v: 1, base, strokes: JSON.parse(ink(5)).strokes }), base), true, 'strokes over an older PNG');
});

// ── hydration: which cached pages a read admits ────────────────────────────
function hydrationFixture() {
  const data = new Map(); const cache = new Map();
  const mocks = { '@/lib/storage': { KEYS, storageKeys: p => [...data.keys()].filter(k => k.startsWith(p)), storageGet: k => structuredClone(data.get(k) ?? null),
    storageSet: (k, v) => { data.set(k, structuredClone(v)); return true; }, storageRemove: k => data.delete(k) } };
  return { data, outbox: loadSource('src/lib/documentOutbox.ts', mocks, cache), hydration: loadSource('src/lib/documentHydration.ts', mocks, cache) };
}

test('a cached page the cloud never held is admitted; one the cloud removed is not', () => {
  const f = hydrationFixture();
  f.data.set(KEYS.DRAWINGS, { 'doc:1': 'synced', 'doc:2': 'never uploaded', 'doc:3': 'removed on another device' });
  const batch = f.hydration.beginDocumentHydration('A', 'doc', ['drawings']);
  const revisions = { 1: 5, 3: 8 };
  batch.accept('drawings', [{ page_key: '1', canvas_data: 'synced' }], () => {
    f.outbox.observeDocumentCollectionSnapshot(scope, revisions);
    for (const [pageKey, revision] of Object.entries(revisions)) f.outbox.observeDocumentCollection({ ...scope, pageKey }, revision);
  }, revisions);
  assert.equal(batch.complete(), true);
  assert.equal(f.outbox.stageDocumentWrite(scope, [{ canvas_data: 'edit' }]).expectedRevision, 5);
  const fresh = f.outbox.stageDocumentWrite({ ...scope, pageKey: '2' }, [{ canvas_data: 'never uploaded, edited' }]);
  assert.equal(fresh.status, 'pending'); assert.equal(fresh.expectedRevision, 0, 'the server refuses it if anything arrived meanwhile');
  assert.equal(f.outbox.stageDocumentWrite({ ...scope, pageKey: '3' }, [{ canvas_data: 'stale' }]).status, 'blocked');
});

test('a page whose notes were all deleted can take a new note in a later visit', () => {
  const f = hydrationFixture();
  f.data.set(KEYS.TEXT_NOTES, { 'doc:5': [] }); // the hook caches the emptied page
  const notes = { ...scope, collection: 'text_notes', pageKey: '5' };
  const batch = f.hydration.beginDocumentHydration('A', 'doc', ['text_notes']);
  const revisions = { 5: 2 }; // written, then emptied
  batch.accept('text_notes', [], () => {
    f.outbox.observeDocumentCollectionSnapshot(notes, revisions);
    f.outbox.observeDocumentCollection(notes, 2);
  }, revisions);
  batch.complete();
  const write = f.outbox.stageDocumentWrite(notes, [{ id: 'n1', content: 'new note' }]);
  assert.equal(write.status, 'pending'); assert.equal(write.expectedRevision, 2);
});

test('a cancelled read certifies nothing', () => {
  const f = hydrationFixture();
  f.data.set(KEYS.DRAWINGS, { 'doc:2': 'never uploaded' });
  const batch = f.hydration.beginDocumentHydration('A', 'doc', ['drawings']);
  batch.accept('drawings', [], () => f.outbox.observeDocumentCollectionSnapshot(scope, {}), {});
  batch.cancel();
  assert.equal(batch.complete(), false);
  assert.equal(f.outbox.stageDocumentWrite({ ...scope, pageKey: '2' }, [{ canvas_data: 'x' }]).status, 'blocked');
});

// ── end to end: the drawings hook, the real save path and a small server ────
function world() {
  const storage = new Map(); // the browser: survives a reload
  const server = { rows: new Map(), revisions: new Map(), receipts: new Map(), online: true, hold: null, writes: [] };
  const client = {
    auth: { getUser: async () => (server.online ? { data: { user: { id: 'alice' } } } : { data: { user: null }, error: { message: 'Failed to fetch' } }),
      getSession: async () => ({ data: { session: { user: { id: 'alice' } } } }) },
    rpc: async (name, args) => {
      if (!server.online) return { error: { message: 'Failed to fetch' } };
      if (name === 'read_document_collection_v2') {
        return { data: { rows: [...server.rows].map(([page, data]) => ({ page_key: page, canvas_data: data })), revisions: Object.fromEntries(server.revisions) }, error: null };
      }
      const page = args.p_page_key ?? '';
      let revision = server.receipts.get(args.p_write_id);
      if (revision === undefined) {
        const current = server.revisions.get(page) ?? 0;
        if (current !== args.p_expected_revision) return { error: { message: 'Document collection revision conflict', code: 'PDC01' } };
        if (args.p_rows.length) server.rows.set(page, args.p_rows[0].canvas_data); else server.rows.delete(page);
        revision = current + 1;
        server.revisions.set(page, revision); server.receipts.set(args.p_write_id, revision); server.writes.push(args);
      }
      if (server.hold) await server.hold; // the answer never reaches a tab that closes
      return { data: revision, error: null };
    },
  };
  /** One page load: fresh module state, same browser storage, same server. */
  function load() {
    const cache = new Map(); const harness = createHookHarness();
    class DocumentConflictError extends Error { code = 'DOCUMENT_CONFLICT'; }
    const mocks = {
      react: harness.react, './useClientReady': { useClientReady: () => true },
      './client': { createClient: () => client }, '@/lib/supabase/client': { createClient: () => client },
      './documentProtocol': { knownDocumentGeneration: () => 'gen', requireDocumentGeneration: async () => 'gen', assertDocumentOwner: async () => {}, registerDocument: async () => 'gen', DocumentConflictError },
      '@/lib/supabase/documentProtocol': { assertDocumentOwner: async () => {}, DocumentConflictError },
      '@/lib/documentLocalData': { deleteLocalDocument: async () => {} },
      '@/lib/storage': { KEYS, storageKeys: prefix => [...storage.keys()].filter(key => key.startsWith(prefix)), storageRemove: key => storage.delete(key),
        storageGet: key => (storage.has(key) ? JSON.parse(storage.get(key)) : null), storageSet: (key, value) => { storage.set(key, JSON.stringify(value)); return true; } },
    };
    const { usePDFDrawings } = loadSource('src/hooks/usePDFDrawings.ts', mocks, cache);
    const db = loadSource('src/lib/supabase/db.ts', mocks, cache);
    const collections = loadSource('src/lib/supabase/documentCollections.ts', mocks, cache);
    const outboxModule = loadSource('src/lib/documentOutbox.ts', mocks, cache);
    const { beginDocumentHydration } = loadSource('src/lib/documentHydration.ts', mocks, cache);
    const render = () => harness.render(() => usePDFDrawings('alice'));
    render(); render();
    const tab = {
      render, draw: (page, data) => { render().saveDrawing('doc', page, data); render(); },
      shown: page => render().getDrawing('doc', page),
      /** What the workspace does when a document opens (and after a retry pass changed something). */
      async open() {
        const hydration = beginDocumentHydration('alice', 'doc', ['drawings']);
        const remote = Object.fromEntries(Object.entries(await db.fetchDrawings('doc', hydration)).map(([page, data]) => [`doc:${page}`, data]));
        render().seedDrawings(remote); render();
        if (hydration.complete() !== false) render().reconcileDrawings('doc', remote);
        render(); await settle();
      },
      /** The same read, one step at a time, for edits that land in between. */
      async read() {
        const hydration = beginDocumentHydration('alice', 'doc', ['drawings']);
        const remote = Object.fromEntries(Object.entries(await db.fetchDrawings('doc', hydration)).map(([page, data]) => [`doc:${page}`, data]));
        return { remote, certify: () => hydration.complete() !== false };
      },
      retry: async () => { await collections.retryPendingDocumentWrites('alice'); await settle(); },
      queue: () => outboxModule.listDocumentWrites('alice').map(entry => entry.status),
      markers: () => JSON.parse(storage.get(`${KEYS.DRAWINGS}_pending`) ?? '[]'),
      close: () => harness.unmount(),
    };
    return tab;
  }
  return { storage, server, load };
}

test('reload while a save is still on its way: the page keeps syncing afterwards', async () => {
  const w = world();
  w.server.rows.set('1', ink(1)); w.server.revisions.set('1', 3);
  let tab = w.load(); await tab.open();
  let release; w.server.hold = new Promise(resolve => { release = resolve; });
  tab.draw(1, ink(1, 2)); await settle();
  assert.deepEqual(tab.markers(), ['doc:1'], 'the save was not confirmed');
  tab.close(); // the tab closes; the server did apply the save, the answer is lost

  w.server.hold = null;
  tab = w.load();
  await Promise.all([tab.open(), tab.retry()]); // the workspace opens the document; the banner retries the queue
  await tab.open(); // re-read after the retry pass, as the workspace does
  release();
  assert.deepEqual(tab.queue(), []);
  assert.deepEqual(tab.markers(), [], 'nothing is unsynced any more');

  tab.draw(1, ink(1, 2, 3)); await settle();
  assert.equal(w.server.rows.get('1'), ink(1, 2, 3), 'the next stroke reaches the cloud');
  assert.deepEqual(tab.queue(), []); assert.deepEqual(tab.markers(), []);
});

test('strokes drawn offline and never queued are uploaded on the next visit', async () => {
  const w = world();
  w.server.rows.set('1', ink(1)); w.server.revisions.set('1', 3);
  let tab = w.load(); await tab.open();
  w.server.online = false;
  tab.draw(1, ink(1, 2)); tab.draw(2, ink(7)); await settle(); // page 2 never existed in the cloud
  assert.deepEqual(tab.queue(), ['pending', 'pending'], 'saves made offline are queued, not dropped');
  tab.close();
  // Worst case: the queue itself is gone too (storage full, or an older build that never queued).
  for (const key of [...w.storage.keys()]) if (key.includes('_outbox_')) w.storage.delete(key);

  w.server.online = true;
  tab = w.load(); await tab.open();
  assert.equal(w.server.rows.get('1'), ink(1, 2)); assert.equal(w.server.rows.get('2'), ink(7));
  assert.deepEqual(tab.queue(), []); assert.deepEqual(tab.markers(), []);
});

test('drawing while the document is still loading no longer strands the page', async () => {
  const w = world();
  w.server.rows.set('1', ink(1)); w.server.revisions.set('1', 3);
  let tab = w.load(); await tab.open(); tab.close(); // an earlier visit cached the page
  tab = w.load();
  tab.draw(1, ink(1, 2)); await settle(); // before the read finished
  assert.deepEqual(tab.queue(), ['blocked']);
  await tab.open();
  assert.equal(w.server.rows.get('1'), ink(1, 2));
  assert.deepEqual(tab.queue(), []); assert.deepEqual(tab.markers(), []);
});

test('newer work saved from another device is never overwritten by a carried-over page', async () => {
  const w = world();
  w.server.rows.set('1', ink(1)); w.server.revisions.set('1', 3);
  let tab = w.load(); await tab.open();
  w.server.online = false;
  tab.draw(1, ink(1, 2)); await settle(); tab.close();
  for (const key of [...w.storage.keys()]) if (key.includes('_outbox_')) w.storage.delete(key);
  // Meanwhile another device replaced the page.
  w.server.online = true; w.server.rows.set('1', ink(1, 50, 51)); w.server.revisions.set('1', 9);

  tab = w.load(); await tab.open();
  assert.equal(w.server.rows.get('1'), ink(1, 50, 51), 'the other device\'s page is intact');
  assert.equal(tab.shown(1), ink(1, 2), 'this device still shows its own unsynced strokes');
  tab.draw(1, ink(1, 2, 3)); await settle(); await tab.retry();
  assert.equal(w.server.rows.get('1'), ink(1, 50, 51));
  assert.deepEqual(tab.queue(), ['conflict'], 'the user is asked: save a copy or discard');
});

// ── the other editors use the same step ────────────────────────────────────
function editorFixture() {
  const values = {}; const cache = new Map(); const harness = createHookHarness();
  const mocks = { react: harness.react, '@/lib/storage': { KEYS, storageKeys: prefix => Object.keys(values).filter(key => key.startsWith(prefix)),
    storageRemove: key => delete values[key], storageGet: key => (key in values ? JSON.parse(JSON.stringify(values[key])) : null),
    storageSet: (key, value) => { values[key] = JSON.parse(JSON.stringify(value)); return true; } } };
  return { values, cache, harness, mocks, outbox: loadSource('src/lib/documentOutbox.ts', mocks, cache) };
}
const note = (id, content) => ({ id, x: 10, y: 10, width: 30, height: 10, content, fontSize: 14, color: '#111111' });

test('text notes carried over unsynced: identical to the cloud clears the marker, built on the cloud is saved again', async () => {
  const f = editorFixture(); const saved = [];
  f.values[KEYS.TEXT_NOTES] = { 'doc:1': [note('a', 'same')], 'doc:2': [note('b', 'old'), note('c', 'added offline')] };
  f.values[`${KEYS.TEXT_NOTES}_pending_owner`] = { 'doc:1': [note('a', 'same')], 'doc:2': [note('b', 'old'), note('c', 'added offline')] };
  const { useTextNotes } = loadSource('src/hooks/useTextNotes.ts', { ...f.mocks,
    '@/lib/supabase/db': { saveTextNotes: async (doc, page, notes) => { saved.push([page, notes.map(n => n.id)]); if (saved.length <= 2) throw Error('No observed cloud revision'); } } }, f.cache);
  const render = () => f.harness.render(() => useTextNotes('owner'));
  render(); const ui = render(); await settle(); // (this harness re-runs effects on every render, so render no further)
  assert.equal(saved.length, 2, 'both pages were tried at load and could not be sent');
  const notes = { ownerId: 'owner', documentId: 'doc', generation: 'gen', collection: 'text_notes', pageKey: '' };
  f.outbox.observeDocumentCollectionSnapshot(notes, { 1: 4, 2: 6 });
  // The cloud holds page 1 as it is here (other key order), and page 2 without the note added offline.
  ui[3]('doc', { 'doc:1': [{ color: '#111111', fontSize: 14, content: 'same', height: 10, width: 30, y: 10, x: 10, id: 'a' }], 'doc:2': [note('b', 'old')] });
  await settle();
  assert.deepEqual(Object.keys(f.values[`${KEYS.TEXT_NOTES}_pending_owner`]), ['doc:2'], 'page 1 is no longer unsynced');
  assert.equal(saved.length, 2, 'page 2 differs from the cloud and was not built on it as far as this tab can tell: left alone');

  // Next visit: page 2 was read from the cloud first, then edited while a later read was on its way.
  const g = editorFixture(); const sent = [];
  g.values[KEYS.TEXT_NOTES] = { 'doc:2': [note('b', 'old')] };
  const second = loadSource('src/hooks/useTextNotes.ts', { ...g.mocks,
    '@/lib/supabase/db': { saveTextNotes: async (doc, page, list) => { sent.push(list.map(n => n.id)); if (sent.length === 1) throw Error('No observed cloud revision'); } } }, g.cache);
  const renderSecond = () => g.harness.render(() => second.useTextNotes('owner'));
  renderSecond(); renderSecond();
  g.outbox.markDocumentCollectionEdited('owner', 'doc', 'text_notes', '2');
  renderSecond()[1]({ 'doc:2': [note('b', 'old'), note('c', 'typed while loading')] }); const edited = renderSecond(); await settle();
  assert.deepEqual(sent, [['b', 'c']], 'the first attempt could not be sent');
  g.outbox.observeDocumentCollectionSnapshot(notes, { 2: 6 });
  edited[3]('doc', { 'doc:2': [note('b', 'old')] }); await settle();
  assert.deepEqual(sent, [['b', 'c'], ['b', 'c']], 'saved again once the read showed the edit builds on the cloud copy');
  f.harness.unmount(); g.harness.unmount();
});

test('blank pages edited while the document was loading are saved again after the read', async () => {
  const f = editorFixture(); const saved = [];
  const page = (id, canvasData) => ({ id, documentId: 'doc', insertAfterPage: 1, createdAt: 1, bgTheme: 'white', ...(canvasData ? { canvasData } : {}) });
  f.values[KEYS.BLANK_PAGES] = [page('p1', 'data:image/png;base64,OLD')];
  const { useBlankPages } = loadSource('src/hooks/useBlankPages.ts', { ...f.mocks,
    '@/lib/supabase/db': { saveBlankPages: async (doc, pages) => { saved.push(pages.map(p => p.canvasData)); if (saved.length === 1) throw Error('No observed cloud revision'); } } }, f.cache);
  const render = () => f.harness.render(() => useBlankPages('owner'));
  render(); render();
  f.outbox.markDocumentCollectionEdited('owner', 'doc', 'blank_pages');
  render().updateCanvasData('p1', 'data:image/png;base64,NEW'); render(); await settle();
  assert.equal(saved.length, 1);
  f.outbox.observeDocumentCollectionSnapshot({ ownerId: 'owner', documentId: 'doc', generation: 'gen', collection: 'blank_pages', pageKey: '' }, { '': 3 });
  // The cloud still holds exactly what this device had cached (images: [] and no theme difference count as equal).
  render().reconcileBlankPages('doc', [{ ...page('p1', 'data:image/png;base64,OLD'), images: [] }]); await settle();
  assert.deepEqual(saved, [['data:image/png;base64,NEW'], ['data:image/png;base64,NEW']]);
  assert.deepEqual(f.values[`${KEYS.BLANK_PAGES}_pending`], [], 'confirmed by the second save');
  f.harness.unmount();
});

test('discarding a document\'s unsaved changes drops its unsynced pages and markers, and nothing else', () => {
  const f = editorFixture();
  Object.assign(f.values, {
    [KEYS.DRAWINGS]: { 'doc:1': 'unsynced', 'doc:2': 'synced', 'doc:3': 'refused by the server', 'other:1': 'keep' }, [`${KEYS.DRAWINGS}_pending`]: ['doc:1', 'other:1'],
    [KEYS.TEXT_NOTES]: { 'doc:1': [note('a', 'unsynced')], 'doc:4': [note('c', 'synced')], 'other:2': [note('b', 'y')] },
    [`${KEYS.TEXT_NOTES}_pending_owner`]: { 'doc:1': [note('a', 'unsynced')], 'other:2': [note('b', 'y')] },
    [KEYS.BLANK_PAGES]: [{ id: 'p', documentId: 'doc' }, { id: 'q', documentId: 'other' }], [`${KEYS.BLANK_PAGES}_pending`]: ['doc', 'other'],
    [KEYS.PAGE_IMAGES]: { doc: { 1: ['unsynced'], 2: ['synced'] }, other: { 1: [] } }, [`${KEYS.PAGE_IMAGES}_pending`]: ['doc:1', 'other:1'],
    [KEYS.BOOKMARKS]: { doc: [{ id: 'bm' }], other: [{ id: 'bm2' }] },
    [KEYS.VOICE_NOTES]: [{ id: 'v', documentId: 'doc' }], [KEYS.ZOOM]: { doc: 1.5 }, [KEYS.DOC_MAP]: { 'a.pdf': 'doc' },
  });
  const { discardLocalDocumentEdits } = loadSource('src/lib/documentLocalData.ts', { ...f.mocks, './storage': f.mocks['@/lib/storage'], './pdfStore': { deletePdfBlob: async () => { throw Error('the PDF must stay'); } } }, f.cache);
  // Page 3 has no marker; its save sits in the queue that is being discarded.
  discardLocalDocumentEdits('doc', [{ collection: 'drawings', pageKey: '3' }]);
  assert.deepEqual(f.values[KEYS.DRAWINGS], { 'doc:2': 'synced', 'other:1': 'keep' }, 'a page that is merely cached stays');
  assert.deepEqual(f.values[`${KEYS.DRAWINGS}_pending`], ['other:1']);
  assert.deepEqual(Object.keys(f.values[KEYS.TEXT_NOTES]), ['doc:4', 'other:2']);
  assert.deepEqual(Object.keys(f.values[`${KEYS.TEXT_NOTES}_pending_owner`]), ['other:2']);
  assert.deepEqual(f.values[KEYS.BLANK_PAGES], [{ id: 'q', documentId: 'other' }]);
  assert.deepEqual(f.values[`${KEYS.BLANK_PAGES}_pending`], ['other']);
  assert.deepEqual(f.values[KEYS.PAGE_IMAGES], { doc: { 2: ['synced'] }, other: { 1: [] } });
  assert.deepEqual(f.values[`${KEYS.PAGE_IMAGES}_pending`], ['other:1']);
  assert.deepEqual(f.values[KEYS.BOOKMARKS], { doc: [{ id: 'bm' }], other: [{ id: 'bm2' }] }, 'no bookmark save was discarded');
  assert.deepEqual(f.values[KEYS.VOICE_NOTES], [{ id: 'v', documentId: 'doc' }], 'recordings are not annotations');
  assert.deepEqual(f.values[KEYS.ZOOM], { doc: 1.5 }); assert.deepEqual(f.values[KEYS.DOC_MAP], { 'a.pdf': 'doc' });

  // An unconfirmed "clear all" covers every page of the document.
  Object.assign(f.values, { [KEYS.DRAWINGS]: { 'doc:2': 'drawn after the clear', 'other:1': 'keep' }, [`${KEYS.DRAWINGS}_pending`]: ['doc:*'] });
  discardLocalDocumentEdits('doc');
  assert.deepEqual(f.values[KEYS.DRAWINGS], { 'other:1': 'keep' }); assert.deepEqual(f.values[`${KEYS.DRAWINGS}_pending`], []);
});

test('deleting a document still removes every cached annotation of it', async () => {
  const f = editorFixture();
  Object.assign(f.values, { [KEYS.DRAWINGS]: { 'doc:2': 'synced', 'other:1': 'keep' }, [KEYS.TEXT_NOTES]: { 'doc:4': [note('c', 'synced')] },
    [KEYS.PAGE_IMAGES]: { doc: { 2: ['synced'] } }, [KEYS.BOOKMARKS]: { doc: [{ id: 'bm' }] }, [KEYS.BLANK_PAGES]: [{ id: 'p', documentId: 'doc' }] });
  const { deleteLocalDocument } = loadSource('src/lib/documentLocalData.ts', { ...f.mocks, './storage': f.mocks['@/lib/storage'], './pdfStore': { deletePdfBlob: async () => {} } }, f.cache);
  await deleteLocalDocument('doc');
  assert.deepEqual(f.values[KEYS.DRAWINGS], { 'other:1': 'keep' }); assert.deepEqual(f.values[KEYS.TEXT_NOTES], {});
  assert.deepEqual(f.values[KEYS.PAGE_IMAGES], {}); assert.deepEqual(f.values[KEYS.BOOKMARKS], {}); assert.deepEqual(f.values[KEYS.BLANK_PAGES], []);
});

// ── found in review ────────────────────────────────────────────────────────
test('a read taken before a save was confirmed decides nothing', async () => {
  const data = new Map();
  const earlier = outbox(data); // an earlier page load queued a save made on revision 4
  read(earlier, { 1: 4 });
  assert.equal(earlier.stageDocumentWrite(scope, [{ canvas_data: 'new' }]).status, 'pending');
  const f = outbox(data); // the page was loaded again
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  await f.retryDocumentWrites('A', async () => 5, async () => 'A'); // the queued save is confirmed at revision 5
  assert.deepEqual(f.listDocumentWrites('A'), []);
  f.observeDocumentCollectionSnapshot(scope, { 1: 4 }); // a read that left before that
  // Acting on it sent a save made on revision 4, which the server must refuse: a false, lasting conflict.
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'derived'), 'waiting');
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'differs'), 'waiting');
  f.observeDocumentCollectionSnapshot(scope, { 1: 5 }); // the read that follows
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'same'), 'settled');
  assert.equal(f.stageDocumentWrite(scope, [{ canvas_data: 'next' }]).expectedRevision, 5);
});

test('content the cloud already holds settles the page even after a refused save', () => {
  const f = outbox();
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  read(f, { 1: 4 });
  f.stageDocumentWrite(scope, [{ canvas_data: 'mine' }]);
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'differs'), 'conflict');
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'derived'), 'conflict', 'a conflict is not sent on its own');
  assert.equal(f.resolveEditedDocumentScope('A', 'doc', 'drawings', '1', 'same'), 'settled');
  assert.deepEqual(f.listDocumentWrites('A'), [], 'nothing is left for the "changes weren\'t saved" panel');
});

test('a read that skipped one of its collections is not certified', () => {
  const f = hydrationFixture();
  const batch = f.hydration.beginDocumentHydration('A', 'doc', ['drawings', 'text_notes']);
  batch.accept('text_notes', [], () => {}, {});
  assert.equal(batch.complete(), false, 'the drawings were never read (the fetch gave up early)');
});

test('a stroke that ends in the same step as the read is certified is saved, not dropped', async () => {
  const w = world();
  w.server.rows.set('1', ink(1)); w.server.revisions.set('1', 3);
  let tab = w.load(); await tab.open(); tab.close();
  tab = w.load();
  const { remote, certify } = await tab.read();
  const ui = tab.render();
  ui.seedDrawings(remote);
  ui.saveDrawing('doc', 1, ink(1, 2)); await settle(); // the pen lifts and the save is queued; nothing has rendered since
  assert.deepEqual(tab.queue(), ['blocked']);
  assert.equal(certify(), true); ui.reconcileDrawings('doc', remote);
  tab.render(); await settle();
  assert.equal(w.server.rows.get('1'), ink(1, 2), 'compared with the stroke included, so it is sent');
  assert.deepEqual(tab.queue(), []); assert.deepEqual(tab.markers(), []);
});

test('a stroke drawn on the old picture while a newer cloud copy was arriving is not sent over it', async () => {
  const w = world();
  w.server.rows.set('1', ink(1)); w.server.revisions.set('1', 3);
  let tab = w.load(); await tab.open(); tab.close();
  w.server.rows.set('1', ink(1, 50)); w.server.revisions.set('1', 9); // another device added a stroke
  tab = w.load();
  const { remote, certify } = await tab.read();
  const ui = tab.render();
  ui.seedDrawings(remote); // the newer copy is taken over, but is not on screen yet
  ui.saveDrawing('doc', 1, ink(1, 2)); // the pen lifts on the old picture
  certify(); ui.reconcileDrawings('doc', remote);
  tab.render(); await settle(); await tab.retry();
  assert.equal(w.server.rows.get('1'), ink(1, 50), 'the other device\'s stroke is intact');
  assert.deepEqual(tab.queue(), ['conflict']);

  // Once the newer copy is on screen, strokes build on it and go out normally.
  const v = world();
  v.server.rows.set('1', ink(1)); v.server.revisions.set('1', 3);
  tab = v.load(); await tab.open(); tab.close();
  v.server.rows.set('1', ink(1, 50)); v.server.revisions.set('1', 9);
  tab = v.load(); await tab.open();
  tab.draw(1, ink(1, 50, 2)); await settle();
  assert.equal(v.server.rows.get('1'), ink(1, 50, 2)); assert.deepEqual(tab.queue(), []);
});

test('an unconfirmed "clear all" from an earlier visit no longer locks the document', async () => {
  const w = world();
  w.server.rows.set('1', ink(1)); w.server.revisions.set('1', 3);
  let tab = w.load(); await tab.open();
  w.server.online = false;
  tab.render().clearAllDrawings('doc'); tab.render(); await settle();
  assert.ok(tab.markers().includes('doc:*'), 'the clear never reached the cloud');
  tab.close();

  w.server.online = true;
  tab = w.load(); await tab.open();
  assert.equal(tab.shown(1), ink(1), 'what the cloud still holds is shown again, rather than cleared a second time unseen');
  assert.deepEqual(tab.markers(), []);
  tab.draw(1, ink(1, 2)); await settle();
  assert.equal(w.server.rows.get('1'), ink(1, 2), 'and the page can be drawn on and saved');

  // A clear that is confirmed leaves the document usable in the same visit.
  tab.render().clearAllDrawings('doc'); tab.render(); await settle();
  assert.equal(w.server.rows.has('1'), false); assert.deepEqual(tab.markers(), []);
  await tab.open();
  tab.draw(1, ink(4)); await settle();
  assert.equal(w.server.rows.get('1'), ink(4)); assert.deepEqual(tab.queue(), []); assert.deepEqual(tab.markers(), []);
});

test('text notes the cloud returns in another order are the same notes', async () => {
  const f = editorFixture(); let attempts = 0;
  const mine = [note('a', 'first'), note('b', 'second')];
  f.values[KEYS.TEXT_NOTES] = { 'doc:1': mine }; f.values[`${KEYS.TEXT_NOTES}_pending_owner`] = { 'doc:1': mine };
  const { useTextNotes } = loadSource('src/hooks/useTextNotes.ts', { ...f.mocks,
    '@/lib/supabase/db': { saveTextNotes: async () => { attempts += 1; throw Error('No observed cloud revision'); } } }, f.cache);
  const render = () => f.harness.render(() => useTextNotes('owner'));
  render(); const ui = render(); await settle();
  f.outbox.observeDocumentCollectionSnapshot({ ownerId: 'owner', documentId: 'doc', generation: 'gen', collection: 'text_notes', pageKey: '' }, { 1: 4 });
  ui[3]('doc', { 'doc:1': [note('b', 'second'), note('a', 'first')] }); await settle();
  assert.deepEqual(f.values[`${KEYS.TEXT_NOTES}_pending_owner`], {}, 'the page is no longer unsynced');
  assert.equal(attempts, 1, 'and nothing was sent again');
  f.harness.unmount();
});

test('a recording in progress is visible to code that is about to reload the page', () => {
  const harness = createHookHarness();
  const { useRecordingLifetime, isRecordingInProgress } = loadSource('src/hooks/useRecordingLifetime.ts', { react: harness.react });
  const recorder = { current: null };
  harness.render(() => useRecordingLifetime(recorder));
  assert.equal(isRecordingInProgress(), false);
  recorder.current = { mediaRecorder: { state: 'inactive' }, stream: { getTracks: () => [] }, intervalId: setInterval(() => {}, 1e6) };
  assert.equal(isRecordingInProgress(), true);
  harness.unmount();
  assert.equal(isRecordingInProgress(), false, 'the recorder cleans up when it goes away');

  const panel = fs.readFileSync(path.join(__dirname, '..', 'src/components/DocumentRecoveryPanel.tsx'), 'utf8');
  assert.match(panel, /discardLocalDocumentEdits\(id, queued\);\s+if \(isRecordingInProgress\(\)\) \{\s+return [^;]+stop the recording/);
});

test('the workspace reads a document again after a failed read', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/app/(app)/workspace/page.tsx'), 'utf8');
  assert.match(source, /syncDoc\(\)\.then\(\(\) => \{ if \(!cancelled\) retry\.failures = 0; \}\)\.catch\(/);
  assert.match(source, /window\.addEventListener\('online', readAgain, \{ once: true \}\);\s+retryTimer = setTimeout\(readAgain,/);
  assert.match(source, /clearTimeout\(retryTimer\); window\.removeEventListener\('online', readAgain\);/);
});

test('the blank page canvas never saves over a picture it has not shown', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/components/BlankPageCanvas.tsx'), 'utf8').replace(/\r\n/g, '\n');
  // No stroke starts while a saved picture is still being decoded.
  assert.match(source, /if \(tool === 'text'\) return;\n[^\n]*\n\s+if \(loadingSaved\.current\) return;/);
  // A stroke that ends after a newer saved picture arrived is given up; the newer picture is shown.
  assert.match(source, /if \(isForeignData\(latestData\.current\)\) \{ paintSaved\(latestData\.current\); return; \}\n\s+onSaveData\(blankPage\.id, canvas\.toDataURL\('image\/png'\)\);/);
  // Its own saves coming back through the props are not painted again.
  assert.match(source, /data !== shownData\.current && !\(data !== undefined && sentData\.current\.includes\(data\)\)/);
});
