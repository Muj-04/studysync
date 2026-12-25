const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');
const { createHookHarness } = require('./hook-harness.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));

const persisted = id => ({ id, documentId: 'doc', pageNumber: 1, audioDataUrl: 'data:audio/webm;base64,YXVkaW8=', duration: 4, timestamp: '2026-01-01T00:00:00Z' });

/**
 * The voice-notes hook as the workspace mounts it, with recordings left in
 * this browser by an earlier visit.
 */
function setup(t, { stored = [], copies = [], user = { id: 'user' }, save } = {}) {
  const harness = createHookHarness();
  let local = structuredClone(stored);
  const saves = [];
  const alerts = [];
  const limits = [];
  const kept = [];
  let recorder;
  const previous = { alert: global.alert, MediaRecorder: global.MediaRecorder, FileReader: global.FileReader };
  global.alert = message => alerts.push(message);
  global.MediaRecorder = class { static isTypeSupported() { return true; } constructor() { recorder = { start() {} }; return recorder; } };
  global.FileReader = class { readAsDataURL() { this.result = persisted('x').audioDataUrl; queueMicrotask(() => this.onload()); } };
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  t.mock.method(global, 'setInterval', () => 1);
  t.mock.method(URL, 'createObjectURL', () => 'blob:local');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  t.after(() => { harness.unmount(); Object.assign(global, previous); });
  const session = { answer: async () => ({ data: { user }, error: null }) };
  const { useVoiceNotes } = loadSource('src/hooks/useVoiceNotes.ts', {
    react: {
      ...harness.react,
      useSyncExternalStore(subscribe, getSnapshot) {
        harness.react.useEffect(() => subscribe(() => {}), [subscribe]);
        return getSnapshot();
      },
    },
    './useRecordingLifetime': { useRecordingLifetime: () => async () => ({ getTracks: () => [] }) },
    '@/lib/storage': { KEYS: { VOICE_NOTES: 'voice' }, storageGet: () => local, storageSet: (_key, value) => { local = value; return true; } },
    '@/lib/recoveryAudio': {
      retainRecoveryAudio: async (owner, note) => { kept.push({ owner, id: note.id }); },
      recoveryAudioIds: async owner => new Set(copies.filter(copy => copy.owner === owner).map(copy => copy.id)),
    },
    '@/lib/supabase/client': { createClient: () => ({ auth: { getUser: () => session.answer(), getSession: async () => ({ data: { session: null } }) } }) },
    '@/lib/supabase/db': {
      fetchVoiceNotes: async () => [], getProfile: async () => null, getStorageBytesUsed: async () => 0,
      saveVoiceNote: async (note, owner) => { saves.push({ id: note.id, owner, size: note.audioBlob.size }); if (save) return save(note, owner); return 'https://example.test/audio'; },
    },
  });
  const render = () => harness.render(() => useVoiceNotes({ onStorageLimitReached: () => limits.push(1) }));
  return { render, saves, alerts, limits, kept, session, recorder: () => recorder };
}
/** Mount, restore the local list, and let the sign-in check answer. */
async function mounted(s) { s.render(); s.render(); await tick(); return s.render(); }

test('a recording left on this device by an earlier visit is uploaded when its document opens', async t => {
  const s = setup(t, { stored: [persisted('left')], copies: [{ owner: 'user', id: 'left' }] });
  const hook = await mounted(s);
  assert.equal(hook.notes[0].syncStatus, undefined, 'restored from this browser, state unknown');
  // The workspace read the document's recordings from the cloud: it has none.
  hook.seedVoiceNotes([], 'doc');
  await tick(); await tick();
  assert.deepEqual(s.saves, [{ id: 'left', owner: 'user', size: 5 }]);
  assert.equal(s.render().notes[0].syncStatus, 'saved');
  assert.deepEqual(s.alerts, []);
  // Reading the document again does not send it a second time.
  s.render().seedVoiceNotes([], 'doc');
  await tick(); await tick();
  assert.equal(s.saves.length, 1);
});

test('a recording that is not in this account\'s own copy store is never uploaded', async t => {
  // The list in localStorage does not say whose it is. Another account that
  // used this browser left "theirs"; only "mine" may go to this account.
  const s = setup(t, { stored: [persisted('theirs'), persisted('mine')], copies: [{ owner: 'someone-else', id: 'theirs' }, { owner: 'user', id: 'mine' }] });
  const hook = await mounted(s);
  hook.seedVoiceNotes([], 'doc');
  await tick(); await tick();
  assert.deepEqual(s.saves.map(save => save.id), ['mine']);
});

test('a recording the cloud already lists is marked as uploaded and not sent again', async t => {
  const s = setup(t, { stored: [persisted('done')], copies: [{ owner: 'user', id: 'done' }] });
  const hook = await mounted(s);
  hook.seedVoiceNotes([{ id: 'done', documentId: 'doc', pageNumber: 1, audioUrl: 'https://example.test/done', duration: 4, timestamp: '2026-01-01T00:00:00Z' }], 'doc');
  await tick(); await tick();
  assert.deepEqual(s.saves, []);
  const notes = s.render().notes;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].syncStatus, 'saved');
  assert.equal(notes[0].audioBlob.size, 5, 'the local audio is kept');
});

test('a left-over upload that fails says nothing, opens no limit dialog, and is tried again when the connection returns', async t => {
  const listeners = new Map();
  const previousWindow = global.window;
  global.window = { addEventListener: (event, fn) => listeners.set(event, fn), removeEventListener: event => listeners.delete(event) };
  t.after(() => { global.window = previousWindow; });
  let fail = true;
  const s = setup(t, { stored: [persisted('left')], copies: [{ owner: 'user', id: 'left' }], save: async () => { if (fail) throw Error('offline'); return 'url'; } });
  const hook = await mounted(s);
  hook.seedVoiceNotes([], 'doc');
  await tick(); await tick();
  assert.equal(s.saves.length, 1);
  assert.deepEqual(s.alerts, [], 'nobody asked for this upload: no message');
  assert.deepEqual(s.limits, []);
  assert.equal(s.render().notes[0].syncStatus, 'failed');
  fail = false;
  listeners.get('online')();
  await tick(); await tick();
  assert.equal(s.saves.length, 2);
  assert.equal(s.render().notes[0].syncStatus, 'saved');
});

test('recordings of another document, deleted ones and ones without audio are left alone', async t => {
  const other = { ...persisted('other'), documentId: 'other-doc' };
  const s = setup(t, { stored: [other], copies: [{ owner: 'user', id: 'other' }, { owner: 'user', id: 'remote-only' }] });
  const hook = await mounted(s);
  hook.seedVoiceNotes([], 'doc');
  await tick(); await tick();
  assert.deepEqual(s.saves, []);
});

test('a recording that ends before the sign-in check answered is still kept and uploaded', async t => {
  // The page's own check never answers (a slow or failing auth server).
  let release;
  const s = setup(t);
  s.session.answer = () => new Promise(resolve => { release = resolve; });
  s.render(); s.render(); await tick();
  const hook = s.render();
  await hook.startRecording('doc', 1);
  // By the time the recording ends, the check can be answered (here: by the next call).
  s.session.answer = async () => ({ data: { user: { id: 'user' } }, error: null });
  s.recorder().ondataavailable({ data: new Blob(['audio']) });
  s.recorder().onstop();
  await tick(); await tick();
  assert.equal(s.kept.length, 1, 'a copy is kept on this device');
  assert.equal(s.kept[0].owner, 'user');
  assert.equal(s.saves.length, 1, 'and the upload is started');
  assert.equal(s.saves[0].owner, 'user');
  release({ data: { user: { id: 'user' } }, error: null });
});

test('a recording made while really signed out stays local and is marked as not uploaded', async t => {
  const s = setup(t, { user: null });
  const hook = await mounted(s);
  await hook.startRecording('doc', 1);
  s.recorder().ondataavailable({ data: new Blob(['audio']) });
  s.recorder().onstop();
  await tick(); await tick();
  assert.deepEqual(s.saves, []);
  const notes = s.render().notes;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].syncStatus, 'failed');
});

test('the local copy of a recording can be kept and listed while the auth server cannot be reached', async t => {
  const rows = new Map();
  const previous = global.indexedDB;
  global.indexedDB = { open() {
    const request = {};
    queueMicrotask(() => {
      request.result = { createObjectStore() {}, close() {}, transaction() {
        const tx = { objectStore: () => ({
          put(value) { rows.set(value.id, value); queueMicrotask(() => tx.oncomplete()); },
          getAllKeys() { const read = {}; queueMicrotask(() => { read.result = [...rows.keys()]; read.onsuccess(); }); return read; },
        }) };
        return tx;
      } };
      request.onsuccess();
    });
    return request;
  } };
  t.after(() => { global.indexedDB = previous; });
  // Offline: the server gives no answer, the session stored on this device names the account.
  const offline = Object.assign(new Error('Failed to fetch'), { name: 'AuthRetryableFetchError', status: 0 });
  const audio = loadSource('src/lib/recoveryAudio.ts', {
    '@/lib/supabase/client': { createClient: () => ({ auth: {
      getUser: async () => ({ data: { user: null }, error: offline }),
      getSession: async () => ({ data: { session: { user: { id: 'user' } } } }),
    } }) },
  });
  await audio.retainRecoveryAudio('user', { id: 'offline-note', documentId: 'doc', pageNumber: 1, audioBlob: new Blob(['audio']) });
  assert.deepEqual([...await audio.recoveryAudioIds('user')], ['offline-note']);
  // Another account's store stays closed.
  await assert.rejects(audio.recoveryAudioIds('someone-else'), /Account changed/);
});
