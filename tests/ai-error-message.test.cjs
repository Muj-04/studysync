const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./load-source.cjs');

test('AI errors show limit messages but never raw server text', () => {
  const { aiErrorMessage } = loadSource('src/lib/gemini.ts', { '@/lib/supabase/client': { createClient: () => ({}) } });
  const generic = 'try again';
  assert.equal(aiErrorMessage(Object.assign(new Error('429: Daily AI limit reached'), { status: 429, detail: 'Daily AI limit reached (40/40 today).' }), generic), 'Daily AI limit reached (40/40 today).');
  assert.equal(aiErrorMessage(Object.assign(new Error('500 Internal Server Error: Internal server error'), { status: 500, detail: 'Internal server error' }), generic), generic);
  assert.equal(aiErrorMessage(new TypeError('Failed to fetch'), generic), generic);
});
