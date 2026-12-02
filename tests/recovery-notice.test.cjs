// Unsaved-changes notice: plain language, only shown when there is something to
// recover, and a confirmed Discard that removes one document's local recovery data
// (snapshots, queued writes, retry markers, recovery-only flag) and nothing else.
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
  const outbox = loadSource('src/lib/documentOutbox.ts', mocks, cache);
  const recovery = loadSource('src/lib/documentRecovery.ts', mocks, cache);
  return { data, outbox, recovery };
}
const scope = (doc, page = '1') => ({ ownerId: 'A', documentId: doc, generation: 'g', collection: 'drawings', pageKey: page });

test('discardDocumentRecovery removes only the chosen document', () => {
  const { data, outbox, recovery } = fixture();
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:1', 'junk', 'Test doc');
  recovery.retainDocumentSnapshot('A', 'doc-2', 'drawing:1', 'keep', 'Other doc');
  recovery.retainDocumentSnapshot('B', 'doc', 'drawing:1', 'other account');
  const w1 = outbox.stageDocumentWrite(scope('doc'), [{ x: 1 }]);
  outbox.stageDocumentWrite(scope('doc', '2'), [{ x: 2 }]);
  outbox.stageDocumentWrite(scope('doc-2'), [{ x: 3 }]);
  data.set(`studysync_document_outbox_A:write:${w1.writeId}:attempt`, Date.now());
  outbox.cancelDocumentWrites('A', 'doc', 'Original document removed.');
  assert.deepEqual(recovery.recoveryDocumentIds('A').sort(), ['doc', 'doc-2']);

  recovery.discardDocumentRecovery('A', 'doc');

  assert.deepEqual(recovery.recoveryDocumentIds('A'), ['doc-2'], 'other document still listed');
  assert.equal(recovery.listLocalDocumentRecovery('A')[0].snapshots['drawing:1'], 'keep');
  assert.equal(outbox.listDocumentWrites('A').length, 1);
  assert.equal(outbox.listDocumentWrites('A')[0].documentId, 'doc-2');
  assert.equal(outbox.isDocumentRecoveryOnly('A', 'doc'), false, 'recovery-only flag cleared');
  assert.equal([...data.keys()].some((k) => k.endsWith(':attempt')), false, 'retry marker removed');
  assert.equal(recovery.listLocalDocumentRecovery('B')[0].snapshots['drawing:1'], 'other account', 'other account untouched');
});

test('a document id that is a prefix of another is not discarded by accident', () => {
  const { recovery } = fixture();
  recovery.retainDocumentSnapshot('A', 'doc', 'drawing:1', 'junk');
  recovery.retainDocumentSnapshot('A', 'doc1', 'drawing:1', 'keep');
  recovery.discardDocumentRecovery('A', 'doc');
  assert.deepEqual(recovery.listLocalDocumentRecovery('A').map((e) => e.documentId), ['doc1']);
});

test('discardDocumentWrites reports how many writes it removed', () => {
  const { outbox } = fixture();
  outbox.stageDocumentWrite(scope('doc'), [{}]);
  outbox.stageDocumentWrite(scope('doc', '2'), [{}]);
  assert.equal(outbox.discardDocumentWrites('A', 'doc'), 2);
  assert.equal(outbox.discardDocumentWrites('A', 'doc'), 0);
});

test('the notice is plain language, hidden when empty, and Discard asks first', () => {
  const src = fs.readFileSync('src/components/DocumentRecoveryPanel.tsx', 'utf8');
  assert.match(src, /if \(!ownerId \|\| dismissed \|\| items\.length === 0\) return null;/, 'nothing shown without recovery data');
  assert.match(src, /Some changes on this device weren&apos;t saved/);
  for (const label of ['Try again', 'Review', 'Save a copy', 'Download', 'Discard', 'Cancel']) {
    assert.match(src, new RegExp(`>${label}<|'${label}'|\\{busy \\? 'Working…' : '${label}'\\}|>\\s*${label} \\{`), `${label} button`);
  }
  assert.match(src, /Delete these changes\? This can&apos;t be undone\./, 'confirmation text');
  assert.match(src, /onClick=\{\(\) => setConfirmDiscard\(item\.id\)\}>Discard</, 'first click only asks');
  assert.match(src, /onClick=\{\(\) => discard\(item\.id, name\)\}>Discard</, 'second click discards');
  assert.doesNotMatch(src, /retained writes|Deletion wins|cloud revision|Export recovery ZIP/, 'no developer jargon');
});
