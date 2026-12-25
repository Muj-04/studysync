const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const { loadSource } = require('./load-source.cjs');

// Run the real workspace hydration effect without mounting its unrelated UI.
function hydrationEffect(overrides = {}) {
  const filename = 'src/app/(app)/workspace/page.tsx';
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
        && node.arguments[0]?.getText(source).includes('const syncDoc =')) effect = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(effect, 'workspace document hydration effect exists');
  const writes = []; const timers = [];
  const deps = {
    beginDocumentHydration: () => ({ accept() {}, cancel() {}, complete() {} }),
    commitHydration: () => {},
    activeDocumentId: 'doc', activeDocument: { id: 'doc', name: 'Document', type: 'pdf', pageCount: 1 }, userId: 'owner',
    upsertDocument: async () => 'doc', updateDocumentId: (...args) => writes.push(['remap', ...args]),
    fetchDrawings: async () => ({}), fetchBlankPages: async () => [], fetchTextNotes: async () => ({}),
    fetchVoiceNotes: async () => [], fetchAllPageImages: async () => ({}),
    seedDrawings: (...args) => writes.push(['drawings', ...args]), seedBlankPages: (...args) => writes.push(['blank', ...args]),
    seedTextNotes: (...args) => writes.push(['notes', ...args]), seedVoiceNotes: (...args) => writes.push(['voice', ...args]),
    seedPageImages: (...args) => writes.push(['images', ...args]), loadLocalPageImages: (...args) => writes.push(['local-images', ...args]),
    pageTextNotes: {}, dbSaveTextNotes: async (...args) => writes.push(['save-notes', ...args]),
    // A failed read is tried again: on reconnect, and after a pause.
    readRetry: { current: { documentId: '', failures: 0 } }, setCloudResync: (...args) => writes.push(['read-again', ...args]),
    window: { addEventListener: (...args) => timers.push(['listen', ...args]), removeEventListener: (...args) => timers.push(['unlisten', ...args]) },
    setTimeout: (callback, delay) => { timers.push(['timer', delay, callback]); return timers.length; }, clearTimeout: (id) => timers.push(['clear', id]),
    console: { log() {}, error() {} }, ...overrides,
  };
  const output = ts.transpileModule(`const effect = ${effect.getText(source)};`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  return { run: new Function(...Object.keys(deps), `${output}; return effect;`)(...Object.values(deps)), writes, timers, readRetry: deps.readRetry };
}

test('navigation before registration returns prevents a stale document remap', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { run, writes } = hydrationEffect({ upsertDocument: () => gate });
  const cleanup = run();
  cleanup?.();
  release('canonical-other-id');
  await new Promise(setImmediate);
  assert.deepEqual(writes, []);
});

test('navigation or sign-out during fetch cannot seed old account data or upload local notes', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { run, writes } = hydrationEffect({ fetchDrawings: () => gate, pageTextNotes: { 'doc:1': [{ id: 'old-account-note' }] } });
  const cleanup = run();
  await new Promise(setImmediate);
  cleanup?.();
  release({ 1: 'old-account-drawing' });
  await new Promise(setImmediate);
  assert.deepEqual(writes, []);
});

test('real blank-page read failure leaves the existing workspace cache untouched', async () => {
  const { fetchBlankPages } = loadSource('src/lib/supabase/documentAnnotations.ts', {
    './dbShared': { userId: async () => 'owner', sb: () => ({
      from: () => ({ select: () => ({ match: async () => ({ data: null, error: { message: 'offline' } }) }) }),
    }) },
  });
  let cached = [{ id: 'blank', documentId: 'doc', canvasData: 'retained' }];
  const { run, writes } = hydrationEffect({ fetchBlankPages, seedBlankPages: pages => { cached = pages; } });
  run();
  await new Promise(setImmediate);
  assert.deepEqual(cached, [{ id: 'blank', documentId: 'doc', canvasData: 'retained' }]);
  assert.deepEqual(writes, []);
});

test('real text-note read failure cannot trigger replacement uploads from a stale local cache', async () => {
  const { fetchTextNotes } = loadSource('src/lib/supabase/documentAnnotations.ts', {
    './dbShared': { userId: async () => 'owner', sb: () => ({
      from: () => ({ select: () => ({ match: async () => ({ data: null, error: { message: 'offline' } }) }) }),
    }) },
  });
  const { run, writes } = hydrationEffect({ fetchTextNotes, pageTextNotes: { 'doc:1': [{ id: 'note', content: 'stale local text' }] } });
  run();
  await new Promise(setImmediate);
  assert.deepEqual(writes, []);
});

test('real bookmark read failure cannot replace cloud bookmarks with stale cached bookmarks', async () => {
  const query = { eq() { return this; }, order: async () => ({ data: null, error: { message: 'offline' } }) };
  const { fetchBookmarks } = loadSource('src/lib/supabase/documentAnnotations.ts', {
    './dbShared': { userId: async () => 'owner', sb: () => ({ from: () => ({ select: () => query }) }) },
  });
  const filename = 'src/app/(app)/workspace/page.tsx';
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
        && node.arguments[0]?.getText(source).includes('fetchBookmarks(activeDocumentId,')) effect = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(effect);
  const writes = [];
  const deps = {
    beginDocumentHydration: () => ({ accept() {}, cancel() {}, complete() {} }),
    commitHydration: () => {},
    activeDocumentId: 'doc', userId: 'owner', fetchBookmarks, bookmarkEditVersions: { current: new Map() },
    KEYS: { BOOKMARKS: 'bookmarks' }, storageGet: () => ({ doc: [{ id: 'stale-bookmark' }] }),
    setBookmarks: marks => writes.push(['state', marks]), dbSaveBookmarks: async (...args) => writes.push(['save', ...args]),
    console: { error() {} },
  };
  const output = ts.transpileModule(`const effect = ${effect.getText(source)};`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  new Function(...Object.keys(deps), `${output}; return effect;`)(...Object.values(deps))();
  await new Promise(setImmediate);
  assert.deepEqual(writes, []);
});

test('successful remote absence does not promote cached text pages into new cloud writes', async () => {
  const cached = { 'doc:1': [{ id: 'deleted-note', content: 'older cached copy' }], 'other:1': [{ id: 'other' }] };
  const { run, writes } = hydrationEffect({ pageTextNotes: cached });
  run();
  await new Promise(setImmediate);
  assert.equal(writes.some(([kind]) => kind === 'save-notes'), false,
    'an absent remote page may have been deleted; hydration must not resurrect its cache');
  assert.equal(cached['doc:1'][0].content, 'older cached copy', 'retain ambiguous local work for recovery');
  assert.equal(cached['other:1'][0].id, 'other');
});

test('a failed read is tried again on reconnect and after a growing pause; leaving cancels both', async () => {
  const pause = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
  const offline = hydrationEffect({ fetchDrawings: async () => { throw Error('Failed to fetch'); } });
  let cleanup = offline.run();
  await pause();
  assert.deepEqual(offline.timers.map(entry => entry.slice(0, 2)), [['listen', 'online'], ['timer', 30000]]);
  assert.deepEqual(offline.writes.filter(([kind]) => kind === 'read-again'), [], 'nothing is read again before either fires');
  offline.timers[1][2](); // the pause is over
  assert.equal(offline.writes.filter(([kind]) => kind === 'read-again').length, 1);
  cleanup();
  assert.deepEqual(offline.timers.slice(2).map(entry => entry.slice(0, 2)), [['clear', 2], ['unlisten', 'online']]);
  offline.timers[1][2](); // a timer that fires after leaving does nothing
  assert.equal(offline.writes.filter(([kind]) => kind === 'read-again').length, 1);
  // The second failure in a row for the same document waits twice as long.
  offline.timers.length = 0; cleanup = offline.run();
  await pause();
  assert.deepEqual(offline.timers[1].slice(0, 2), ['timer', 60000]);
  cleanup();

  // A deleted document is not asked for again.
  const deleted = hydrationEffect({ upsertDocument: async () => { throw Object.assign(Error('This document was deleted.'), { code: 'DOCUMENT_CONFLICT' }); } });
  deleted.run();
  await pause();
  assert.deepEqual(deleted.timers, []);

  // A read that works resets the count.
  const fine = hydrationEffect({ reconcileDocumentRecovery: () => {} });
  fine.readRetry.current = { documentId: 'doc', failures: 3 };
  fine.run();
  await pause();
  assert.equal(fine.readRetry.current.failures, 0); assert.deepEqual(fine.timers, []);
});
