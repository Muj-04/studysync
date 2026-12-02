// Appearance: accent, background and sidebar colours are no longer customisable.
// StudySync always uses its brand palette, and choices saved by older builds
// (in localStorage, the database or inline styles) no longer change the look.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./load-source.cjs');

const read = (p) => fs.readFileSync(p, 'utf8');

function fakeDocument() {
  const props = new Map();
  const attrs = new Map();
  const documentElement = {
    style: {
      setProperty: (k, v) => props.set(k, v),
      removeProperty: (k) => props.delete(k),
    },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
  };
  return { props, attrs, document: { documentElement, body: { style: {} } } };
}

test('applyPreferences clears colour overrides left by older builds', () => {
  const { applyPreferences, LEGACY_COLOR_PROPS } = loadSource('src/lib/preferences.ts');
  const { props, attrs, document } = fakeDocument();
  for (const p of LEGACY_COLOR_PROPS) props.set(p, '#ff6600');
  props.set('--font-body', 'x');
  global.document = document;
  try {
    applyPreferences({ theme: 'light', fontSize: 'large', fontFamily: 'default', accentColor: 'Orange', bgColor: '#000', sidebarColor: '#000' });
  } finally {
    delete global.document;
  }
  for (const p of ['--accent', '--accent-hover', '--accent-muted', '--violet', '--violet-muted', '--bg-app', '--bg-panel', '--bg-sidebar']) {
    assert.equal(props.has(p), false, `${p} cleared`);
  }
  assert.equal(attrs.get('data-theme'), 'light', 'theme still applies');
  assert.equal(document.body.style.fontSize, '16px', 'font size still applies');
  assert.match(props.get('--font-body'), /Geist/, 'font family still applies');
});

test('Appearance settings no longer offer colour pickers', () => {
  const src = read('src/features/settings/AppearanceSection.tsx');
  assert.doesNotMatch(src, /ColorPickerField|ACCENT_PRESETS|accent_color|bg_color|sidebar_color/);
  for (const key of ['set_app_language', 'set_app_theme', 'set_app_font_size', 'set_app_font_family']) {
    assert.match(src, new RegExp(`t\\('${key}'\\)`), `${key} still shown`);
  }
  assert.equal(fs.existsSync('src/features/settings/ColorPickerField.tsx'), false);
});

test('anti-flash script drops old saved colours and never sets them', () => {
  const layout = read('src/app/layout.tsx');
  assert.match(layout, /\['studysync_accent_color','studysync_bg_color','studysync_sidebar_color'\]\.forEach\(function\(k\)\{try\{localStorage\.removeItem\(k\)\}/);
  assert.doesNotMatch(layout, /setProperty\('--accent'|setProperty\('--bg-app'|setProperty\('--bg-panel'/);
});

test('no page copies saved colours into the browser any more', () => {
  for (const file of [
    'src/app/(app)/dashboard/page.tsx',
    'src/app/(app)/workspace/page.tsx',
    'src/app/(app)/settings/page.tsx',
    'src/app/(app)/community/profile/[userId]/page.tsx',
    'src/lib/storage.ts',
    'src/lib/supabase/preferences.ts',
  ]) {
    assert.doesNotMatch(read(file), /accent_color|bg_color|sidebar_color|ACCENT_COLOR|BG_COLOR|SIDEBAR_COLOR/, file);
  }
});
