// New StudySync logo: every brand spot uses the shared BrandMark, the icon files
// exist at the sizes browsers and phones expect, and returning visitors don't
// keep the old icons from the service-worker cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function pngSize(p) {
  const buf = fs.readFileSync(path.join(root, p));
  assert.equal(buf.toString('ascii', 1, 4), 'PNG', `${p} is a PNG`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('icon files exist at the right sizes', () => {
  for (const [file, size] of [
    ['public/icon-192.png', 192],
    ['public/icon-512.png', 512],
    ['public/icon-maskable-512.png', 512],
    ['public/apple-touch-icon.png', 180],
    ['public/favicon-32.png', 32],
    ['public/brand/studysync-mark.png', 128],
  ]) {
    assert.deepEqual(pngSize(file), { width: size, height: size }, file);
  }
  assert.ok(fs.statSync(path.join(root, 'src/app/favicon.ico')).size > 0, 'favicon.ico present');
});

test('manifest icons point at real files, with a dedicated maskable icon', () => {
  const manifest = JSON.parse(read('public/manifest.json'));
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.join(root, 'public', icon.src)), `${icon.src} exists`);
  }
  const maskable = manifest.icons.find((i) => i.purpose === 'maskable');
  assert.equal(maskable.src, '/icon-maskable-512.png');
});

test('layout links the apple touch icon and png favicon', () => {
  const layout = read('src/app/layout.tsx');
  assert.match(layout, /rel="apple-touch-icon" href="\/apple-touch-icon\.png"/);
  assert.match(layout, /rel="icon" type="image\/png" sizes="32x32" href="\/favicon-32\.png"/);
});

test('service worker cache is bumped so old icons are dropped', () => {
  const sw = read('public/sw.js');
  assert.doesNotMatch(sw, /const CACHE = 'studysync-v1'/);
  assert.match(sw, /const CACHE = 'studysync-v\d+'/);
});

test('brand spots use BrandMark instead of the old book icon or "S" tile', () => {
  const files = [
    'src/components/LeftRail.tsx',
    'src/app/page.tsx',
    'src/app/login/page.tsx',
    'src/app/register/page.tsx',
    'src/app/forgot-password/page.tsx',
    'src/app/reset-password/page.tsx',
    'src/components/LandingHero.tsx',
  ];
  for (const file of files) {
    const src = read(file);
    assert.match(src, /import BrandMark from '@\/components\/BrandMark'/, `${file} imports BrandMark`);
    assert.match(src, /<BrandMark\b/, `${file} renders BrandMark`);
  }
  assert.doesNotMatch(read('src/components/LeftRail.tsx'), /background: 'var\(--accent\)'[\s\S]{0,300}>\s*S\s*</, 'old "S" tile removed');
  for (const file of files.slice(1)) {
    assert.doesNotMatch(read(file), /<BookOpen size=\{1[6-9]\}[^>]*\/>\s*<\/span>\s*StudySync|brandMark\}><BookOpen/, `${file} has no old book brand mark`);
  }
});

test('BrandMark is decorative and points at the shipped asset', () => {
  const src = read('src/components/BrandMark.tsx');
  assert.match(src, /BRAND_MARK_SRC = '\/brand\/studysync-mark\.png'/);
  assert.match(src, /alt=""/);
  assert.match(src, /aria-hidden="true"/);
});

test('in-app logo has no box: the mark is a transparent RGBA image', () => {
  const buf = fs.readFileSync(path.join(root, 'public/brand/studysync-mark.png'));
  assert.equal(buf[25], 6, 'PNG colour type 6 = RGBA (transparent background)');
  assert.doesNotMatch(read('src/components/BrandMark.tsx'), /borderRadius/, 'no rounded tile');
});

test('wordmark: "Study" inherits the text colour, "Sync" is brand purple', () => {
  const src = read('src/components/Wordmark.tsx');
  assert.match(src, /Study<span[^>]*color: SYNC_COLOR\[tone\][^>]*>Sync<\/span>/);
  assert.match(src, /dark: '#8B5CF6'/);
  assert.match(src, /light: '#7540DF'/);
  const css = read('src/app/globals.css');
  assert.match(css, /:root \{\n  --brand-sync: #8B5CF6/);
  assert.match(css, /\[data-theme="light"\] \{\n  --brand-sync: #7540DF/);
  for (const [file, tone] of [
    ['src/components/LeftRail.tsx', 'auto'],
    ['src/app/page.tsx', 'dark'],
    ['src/app/login/page.tsx', 'light'],
    ['src/app/register/page.tsx', 'light'],
    ['src/app/forgot-password/page.tsx', 'light'],
    ['src/app/reset-password/page.tsx', 'light'],
  ]) {
    assert.match(read(file), new RegExp(`<Wordmark tone="${tone}" />`), `${file} uses the ${tone} wordmark`);
  }
});

test('old icon-box styles that would wrap the wordmark span are gone', () => {
  assert.doesNotMatch(read('src/app/register/RegisterPage.module.css'), /\.brand span,\n\.mobileBrand span/);
  assert.doesNotMatch(read('src/app/login/page.tsx'), /\.login-brand > span, \.mobile-brand > span/);
});
