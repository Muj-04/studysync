const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AuthRetryableFetchError, AuthApiError, AuthSessionMissingError } = require('@supabase/supabase-js');
const { loadSource } = require('./load-source.cjs');

const stored = { user: { id: 'stored-user' } };
function client(getUserResult, session = stored) {
  return { auth: { getUser: async () => getUserResult, getSession: async () => ({ data: { session } }) } };
}
const { getSignedInUser, loginPathForCurrentPage } = loadSource('src/lib/supabase/signedInUser.ts', {
  '@/lib/supabase/client': { createClient: () => { throw new Error('a client is always passed in these tests'); } },
});

test('a confirmed user is returned as-is', async () => {
  const res = await getSignedInUser(client({ data: { user: { id: 'server-user' } }, error: null }));
  assert.equal(res.data.user.id, 'server-user');
});

test('a network failure falls back to the session stored on the device instead of signing out', async () => {
  const res = await getSignedInUser(client({ data: { user: null }, error: new AuthRetryableFetchError('Failed to fetch', 0) }));
  assert.equal(res.data.user.id, 'stored-user');
});

test('a server error (5xx) also keeps the stored session', async () => {
  const res = await getSignedInUser(client({ data: { user: null }, error: new AuthApiError('upstream', 503, 'unexpected_failure') }));
  assert.equal(res.data.user.id, 'stored-user');
});

test('no stored session means signed out', async () => {
  const res = await getSignedInUser(client({ data: { user: null }, error: new AuthSessionMissingError() }));
  assert.equal(res.data.user, null);
});

test('a session the server rejects means signed out, even if one is stored', async () => {
  for (const status of [400, 401, 403]) {
    const res = await getSignedInUser(client({ data: { user: null }, error: new AuthApiError('bad jwt', status, 'bad_jwt') }));
    assert.equal(res.data.user, null, `status ${status}`);
  }
});

test('a network failure with nothing stored is still signed out', async () => {
  const res = await getSignedInUser(client({ data: { user: null }, error: new AuthRetryableFetchError('Failed to fetch', 0) }, null));
  assert.equal(res.data.user, null);
});

test('the login link brings the person back to the page they were on', () => {
  const original = global.window;
  try {
    global.window = { location: { pathname: '/settings', search: '' } };
    assert.equal(loginPathForCurrentPage(), '/login?redirect=%2Fsettings');
    global.window = { location: { pathname: '/room/abc', search: '?x=1' } };
    assert.equal(loginPathForCurrentPage(), '/login?redirect=%2Froom%2Fabc%3Fx%3D1');
    global.window = { location: { pathname: '/', search: '' } };
    assert.equal(loginPathForCurrentPage(), '/login');
  } finally {
    if (original === undefined) delete global.window; else global.window = original;
  }
});
