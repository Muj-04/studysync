const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');

const { filesWithinDocumentLimit, isDocumentQuotaError, isDocumentNotRegisteredError, DOCUMENT_NOT_REGISTERED_MESSAGE } = loadSource('src/lib/documentLimit.ts');
const idOf = async (f) => f.id ?? null;

test('a new device with no open tabs cannot pass the limit: the account already has 3 documents', async () => {
  const { allowed, blocked } = await filesWithinDocumentLimit([{ id: 'new' }], 3, new Set(['a', 'b', 'c']), idOf);
  assert.deepEqual(allowed, []); assert.equal(blocked, 1);
});

test('re-opening a document the account already has is always allowed', async () => {
  const { allowed, blocked } = await filesWithinDocumentLimit([{ id: 'b' }], 3, new Set(['a', 'b', 'c']), idOf);
  assert.deepEqual(allowed, [{ id: 'b' }]); assert.equal(blocked, 0);
});

test('only as many new files as there is room for', async () => {
  const files = [{ id: 'x' }, { id: 'y' }, { id: 'z' }];
  const { allowed, blocked } = await filesWithinDocumentLimit(files, 3, new Set(['a']), idOf);
  assert.deepEqual(allowed, [{ id: 'x' }, { id: 'y' }]); assert.equal(blocked, 1);
});

test('the same new file picked twice counts once', async () => {
  const { allowed, blocked } = await filesWithinDocumentLimit([{ id: 'x' }, { id: 'x' }], 3, new Set(['a', 'b']), idOf);
  assert.equal(allowed.length, 2); assert.equal(blocked, 0);
});

test('files whose id cannot be worked out count as new', async () => {
  const failing = async () => { throw new Error('no'); };
  const { allowed, blocked } = await filesWithinDocumentLimit([{}, {}], 3, new Set(['a', 'b']), failing);
  assert.equal(allowed.length, 1); assert.equal(blocked, 1);
});

test('unlimited plans are never blocked', async () => {
  const files = Array.from({ length: 10 }, (_, i) => ({ id: String(i) }));
  const { allowed, blocked } = await filesWithinDocumentLimit(files, Infinity, new Set(['a', 'b', 'c']), idOf);
  assert.equal(allowed.length, 10); assert.equal(blocked, 0);
});

test('quota and not-registered errors are recognised', () => {
  assert.equal(isDocumentQuotaError({ code: 'PDQ01', message: 'Document quota exceeded' }), true);
  assert.equal(isDocumentQuotaError(new Error('Document quota exceeded')), true);
  assert.equal(isDocumentQuotaError(new Error('network')), false);
  assert.equal(isDocumentNotRegisteredError(new Error(DOCUMENT_NOT_REGISTERED_MESSAGE)), true);
  assert.equal(isDocumentNotRegisteredError(new Error('Failed to fetch')), false);
});
