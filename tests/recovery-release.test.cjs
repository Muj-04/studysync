// Recovery captures are released once the server confirms the same value, so the
// "changes weren't saved" notice only appears for work that is really unsaved.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./load-source.cjs');

function fixture() {
  const data = new Map();
  const storage = {
    KEYS: { DRAWINGS: 'drawings', TEXT_NOTES: 'text', BLANK_PAGES: 'blank', VOICE_NOTES: 'voice', PAGE_IMAGES: 'images', KEY_TERMS: 'terms', BOOKMARKS: 'bookmarks' },
    storageKeys: (p) => [...data.keys()].filter((k) => k.startsWith(p)),
    storageGet: (k) => structuredClone(data.get(k) ?? null),
    storageSet: (k, v) => { data.set(k, structuredClone(v)); return true; },
    storageRemove: (k) => data.delete(k) || true,
  };
  const cache = new Map();
  const mocks = { '@/lib/storage': storage };
  loadSource('src/lib/documentOutbox.ts', mocks, cache);
  const recovery = loadSource('src/lib/documentRecovery.ts', mocks, cache);
  return { data, recovery };
}

test('release never throws, even when storage is unavailable', () => {
  const { recovery } = fixture();
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:1', 'v', 'Doc');
  const broken = loadSource('src/lib/documentRecovery.ts', { '@/lib/storage': { KEYS: {}, storageGet: () => { throw new Error('denied'); }, storageKeys: () => { throw new Error('denied'); } } }, new Map());
  assert.doesNotThrow(() => broken.releaseDocumentSnapshot('A', 'doc', 'drawing:1', 'v'));
  assert.equal(broken.reconcileDocumentRecovery('A', 'doc', {}, ['source']), 0);
});

test('a confirmed save releases the capture of exactly that value', () => {
  const { recovery } = fixture();
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:1', 'stroke-v1', 'Doc');
  assert.deepEqual(recovery.recoveryDocumentIds('A'), ['doc']);
  recovery.releaseDocumentSnapshot('A', 'doc', 'drawing:1', 'stroke-v1');
  assert.deepEqual(recovery.recoveryDocumentIds('A'), [], 'nothing left to recover');
});

test('a newer edit made during the save keeps its capture', () => {
  const { recovery } = fixture();
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:1', 'stroke-v1', 'Doc');
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:1', 'stroke-v2', 'Doc');
  recovery.releaseDocumentSnapshot('A', 'doc', 'drawing:1', 'stroke-v1');
  const [entry] = recovery.listLocalDocumentRecovery('A');
  assert.equal(entry.snapshots['drawing:1'], 'stroke-v2');
});

test('release ignores other accounts and other kinds', () => {
  const { recovery } = fixture();
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:1', 'x', 'Doc');
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:2', 'x', 'Doc');
  recovery.retainDocumentSnapshot('B', 'doc', 'drawing:1', 'x', 'Doc');
  recovery.releaseDocumentSnapshot('A', 'doc', 'drawing:1', 'x');
  assert.deepEqual(Object.keys(recovery.listLocalDocumentRecovery('A')[0].snapshots), ['drawing:2']);
  assert.equal(recovery.listLocalDocumentRecovery('B').length, 1);
  recovery.releaseDocumentSnapshot(null, 'doc', 'drawing:2', 'x');
  assert.equal(recovery.listLocalDocumentRecovery('A').length, 1, 'no owner, no change');
});

test('reconcile drops captures the server holds verbatim, regardless of key order', () => {
  const { data, recovery } = fixture();
  recovery.retainDocumentSnapshot('A', 'doc', 'text_notes:3', [{ id: 'n1', text: 'hi', x: 1 }], 'Doc');
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:1', 'local-only', 'Doc');
  recovery.retainDocumentSnapshot('A', 'doc', 'source', { filename: 'a.pdf' }, 'Doc');
  // An older page load's capture (different capture id) is also covered.
  data.set('studysync_document_recovery_A:doc:drawing%3A2:old-tab', { ownerId: 'A', documentId: 'doc', kind: 'drawing:2', value: 'saved', updatedAt: 1 });

  const dropped = recovery.reconcileDocumentRecovery('A', 'doc', {
    'text_notes:3': [{ x: 1, text: 'hi', id: 'n1' }],
    'drawing:1': 'server-differs',
    'drawing:2': 'saved',
  }, ['source']);

  assert.equal(dropped, 3);
  const [entry] = recovery.listLocalDocumentRecovery('A');
  assert.deepEqual(Object.keys(entry.snapshots), ['drawing:1'], 'only the differing capture remains');
});

test('reconcile with nothing confirmed keeps everything', () => {
  const { recovery } = fixture();
  recovery.retainDocumentSnapshot('A', 'doc', 'source', { filename: 'a.pdf' }, 'Doc');
  assert.equal(recovery.reconcileDocumentRecovery('A', 'doc', {}), 0);
  assert.equal(recovery.reconcileDocumentRecovery('A', 'other', {}, ['source']), 0);
  assert.deepEqual(recovery.recoveryDocumentIds('A'), ['doc']);
});

test('hooks release only after the server write resolves', () => {
  const drawings = fs.readFileSync('src/hooks/usePDFDrawings.ts', 'utf8');
  assert.match(drawings, /dbSaveDrawing\([\s\S]*?\)\.then\(\(\) => \{\s*acknowledge\(\);\s*releaseDocumentSnapshot/);
  const notes = fs.readFileSync('src/hooks/useTextNotes.ts', 'utf8');
  assert.match(notes, /\.then\(\(\) => \{[\s\S]*?releaseDocumentSnapshot\((?:userId|owner)[\s\S]*?\.catch/);
  const images = fs.readFileSync('src/hooks/usePDFPageImages.ts', 'utf8');
  assert.match(images, /await dbSavePageImages\([^)]*\);\s*(\/\/[^\n]*\n\s*)?releaseDocumentSnapshot/);
  const blank = fs.readFileSync('src/hooks/useBlankPages.ts', 'utf8');
  assert.match(blank, /dbSaveBlankPages\(docId, docPages[^)]*\)\s*\.then\(\(\) => \{\s*releaseDocumentSnapshot/);
  const page = fs.readFileSync('src/app/(app)/workspace/page.tsx', 'utf8');
  assert.match(page, /dbSaveBookmarks\([^)]*\)\s*\.then\(\(\) => releaseDocumentSnapshot/);
  assert.match(page, /reconcileDocumentRecovery\(userId, canonicalId, confirmedRemote, \['source'\]\)/);
  assert.match(page, /upsertDocument\(\{[\s\S]*?\}\)\.then\(\(\) => \{\s*reconcileDocumentRecovery\(userIdRef\.current, docId, \{\}, \['source'\]\)/);
});
