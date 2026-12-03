const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');
const { createHookHarness } = require('./hook-harness.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));

// localStorage with a size limit, like iPad Safari's ~5 MB.
function quotaStorage(limit) {
  const data = new Map();
  const size = () => [...data].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    data,
    storageGet: (k) => (data.has(k) ? JSON.parse(data.get(k)) : null),
    storageSet: (k, v) => {
      const raw = JSON.stringify(v);
      const before = data.get(k);
      data.set(k, raw);
      if (size() > limit) { if (before === undefined) data.delete(k); else data.set(k, before); return false; }
      return true;
    },
    storageKeys: (p) => [...data.keys()].filter(k => k.startsWith(p)),
    storageRemove: (k) => { data.delete(k); return true; },
  };
}

test('cache keys pruned under storage pressure match the app storage keys', () => {
  const { KEYS } = loadSource('src/lib/storage.ts');
  const { CACHE_KEYS } = loadSource('src/lib/storagePressure.ts');
  assert.equal(CACHE_KEYS.DRAWINGS, KEYS.DRAWINGS);
  assert.equal(CACHE_KEYS.PAGE_IMAGES, KEYS.PAGE_IMAGES);
  assert.equal(CACHE_KEYS.BLANK_PAGES, KEYS.BLANK_PAGES);
});

test('a full device frees cached pages that are already in the cloud, never unsynced ones', () => {
  const s = quotaStorage(3000);
  const pressure = loadSource('src/lib/storagePressure.ts', { '@/lib/storage': s });
  const big = 'x'.repeat(900);
  s.storageSet('studysync_drawings', { 'doc:1': big, 'doc:2': big, 'doc:3': 'unsynced' });
  s.storageSet('studysync_drawings_pending', ['doc:3']);
  s.storageSet('studysync_page_images', { doc: { 1: [big], 4: ['unsynced image'] } });
  s.storageSet('studysync_page_images_pending', ['doc:4']);
  assert.equal(s.storageSet('studysync_document_outbox_A:write:w', { rows: ['y'.repeat(500)] }), false, 'storage starts full');

  assert.equal(pressure.storageSetWithRelief('studysync_document_outbox_A:write:w', { rows: ['y'.repeat(500)] }), true);
  assert.deepEqual(s.storageGet('studysync_drawings'), { 'doc:3': 'unsynced' });
  assert.deepEqual(s.storageGet('studysync_page_images'), { doc: { 4: ['unsynced image'] } });
});

test('a cache that no longer fits keeps the pages still waiting to sync', () => {
  const s = quotaStorage(1500);
  const pressure = loadSource('src/lib/storagePressure.ts', { '@/lib/storage': s });
  s.storageSet('studysync_drawings_pending', ['doc:9']);
  pressure.writeCache('studysync_drawings', { 'doc:1': 'x'.repeat(2000), 'doc:9': 'new strokes' });
  assert.deepEqual(s.storageGet('studysync_drawings'), { 'doc:9': 'new strokes' });
});

test('drawing on a full device still uploads the drawing, without a popup', async (t) => {
  const s = quotaStorage(2000);
  s.storageSet('filler', 'z'.repeat(1900)); // something else already filled the device
  const uploads = [];
  const alerts = [];
  const originalAlert = global.alert; global.alert = (m) => alerts.push(m);
  t.after(() => { global.alert = originalAlert; });
  const harness = createHookHarness();
  const cache = new Map();
  const mocks = {
    react: harness.react, './useClientReady': { useClientReady: () => false },
    '@/lib/storage': { KEYS: loadSource('src/lib/storage.ts').KEYS, ...s },
    '@/lib/supabase/client': { createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'A' } } }) } }) },
    '@/lib/supabase/db': { saveDrawing: async (...args) => { uploads.push(args); } },
  };
  const { usePDFDrawings } = loadSource('src/hooks/usePDFDrawings.ts', mocks, cache);
  const hook = harness.render(() => usePDFDrawings('A')); await tick();
  const strokes = 'data:image/png;base64,' + 'q'.repeat(3000); // larger than the whole quota
  assert.doesNotThrow(() => hook.saveDrawing('doc', 1, strokes));
  await tick();
  assert.equal(uploads.length, 1, 'the drawing reached the cloud save');
  assert.equal(uploads[0][2], strokes);
  assert.deepEqual(alerts, [], 'no blocking popup');
  assert.equal(harness.render(() => usePDFDrawings('A')).getDrawing('doc', 1), strokes, 'still shown on the page');
  const recovery = loadSource('src/lib/documentRecovery.ts', mocks, cache);
  assert.equal(recovery.hasMemoryOnlyRecovery('A'), false, 'the safety copy was released after the upload');
  harness.unmount();
});

function fullDeviceHook(path, exportName, s, db) {
  const harness = createHookHarness();
  const mocks = {
    react: harness.react,
    '@/lib/storage': { KEYS: loadSource('src/lib/storage.ts').KEYS, ...s },
    '@/lib/supabase/client': { createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'A' } } }) } }) },
    '@/lib/supabase/db': db,
  };
  const hook = loadSource(path, mocks)[exportName];
  const render = () => harness.render(() => hook('A'));
  render();
  return { render, harness };
}

test('an image edited on a full device stays in the device cache until it is uploaded', async (t) => {
  // The cache is already full of a page that is safely in the cloud.
  const s = quotaStorage(4000);
  s.storageSet('studysync_page_images', { other: { 1: [{ id: 'synced', src: 'x'.repeat(3000) }] } });
  let releaseUpload; const uploading = new Promise(resolve => { releaseUpload = resolve; });
  const { render, harness } = fullDeviceHook('src/hooks/usePDFPageImages.ts', 'usePDFPageImages', s,
    { savePageImages: () => uploading, fetchAllPageImages: async () => ({}) });
  t.after(() => harness.unmount());
  t.mock.timers.enable({ apis: ['setTimeout'] });

  render().setPageImages('doc', 2, [{ id: 'new', src: 'y'.repeat(600) }]);
  render();
  // Listed as waiting, and kept in the cache: only the synced page made room.
  assert.deepEqual(s.storageGet('studysync_page_images_pending'), ['doc:2']);
  assert.deepEqual(s.storageGet('studysync_page_images'), { doc: { 2: [{ id: 'new', src: 'y'.repeat(600) }] } });
  releaseUpload();
});

test('a blank page edited on a full device stays in the device cache until it is uploaded', async (t) => {
  const s = quotaStorage(4000);
  s.storageSet('studysync_blankpages', [{ id: 'old', documentId: 'synced-doc', insertAfterPage: 0, createdAt: 1, canvasData: 'x'.repeat(3500) }]);
  const { render, harness } = fullDeviceHook('src/hooks/useBlankPages.ts', 'useBlankPages', s,
    { saveBlankPages: () => new Promise(() => {}), fetchAllBlankPages: async () => [] });
  t.after(() => harness.unmount());

  const page = render().insertBlankPage('doc', 1);
  render();
  assert.deepEqual(s.storageGet('studysync_blankpages_pending'), ['doc']);
  const cached = s.storageGet('studysync_blankpages');
  assert.deepEqual(cached.map(p => p.id), [page.id], 'the new page is kept; the synced one made room');
});
