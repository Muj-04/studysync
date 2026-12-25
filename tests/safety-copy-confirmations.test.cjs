// A batch of small fixes:
// - delete buttons need two presses (voice notes, text notes, blank pages,
//   page images, community posts and comments, removing a friend);
// - public text says only what the product does, and names the limits;
// - the local agent settings file is not part of the repository.
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadSource } = require('./load-source.cjs');
const { createHookHarness } = require('./hook-harness.cjs');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');

// ── the two-press delete button ─────────────────────────────────────────────
function mountButton(props) {
  const harness = createHookHarness();
  const element = (type, elementProps) => ({ type, props: elementProps });
  const { default: ConfirmDeleteButton, CONFIRM_DELETE_MS } = loadSource('src/components/ConfirmDeleteButton.tsx', {
    react: harness.react,
    'react/jsx-runtime': { jsx: element, jsxs: element },
  });
  const render = () => harness.render(() => ConfirmDeleteButton(props)).props;
  return { render, unmount: harness.unmount, CONFIRM_DELETE_MS };
}
const click = () => { const event = { stopped: false, stopPropagation() { this.stopped = true; } }; return event; };

test('the first press asks, the second press deletes', () => {
  let deleted = 0;
  const button = mountButton({ onConfirm: () => { deleted += 1; }, label: 'Delete voice note', children: 'icon' });
  let view = button.render();
  assert.equal(view.children, 'icon');
  assert.equal(view['aria-label'], 'Delete voice note');

  view.onClick(click());
  view = button.render();
  assert.equal(deleted, 0, 'one press must not delete');
  assert.equal(view.children, 'Delete?');
  assert.match(view['aria-label'], /press again to confirm/);
  assert.equal(view.style.opacity, 1, 'a button that is hidden until hover stays visible while it asks');

  view.onClick(click());
  view = button.render();
  assert.equal(deleted, 1);
  assert.equal(view.children, 'icon', 'back to normal after deleting');
  button.unmount();
});

test('the question goes away by itself, and when the focus moves on', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let deleted = 0;
    const button = mountButton({ onConfirm: () => { deleted += 1; }, label: 'Delete note', children: 'icon' });
    let view = button.render();
    view.onClick(click());
    view = button.render();
    assert.equal(view.children, 'Delete?');
    mock.timers.tick(button.CONFIRM_DELETE_MS + 1);
    view = button.render();
    assert.equal(view.children, 'icon');
    // A press after that is a first press again.
    view.onClick(click());
    view = button.render();
    assert.equal(deleted, 0);
    view.onBlur();
    view = button.render();
    assert.equal(view.children, 'icon');
    assert.equal(deleted, 0);
    button.unmount();
  } finally {
    mock.timers.reset();
  }
});

test('a press on the button does not open the card under it', () => {
  const button = mountButton({ onConfirm() {}, label: 'Delete note', children: 'icon', stopPropagation: true });
  const event = click();
  button.render().onClick(event);
  assert.equal(event.stopped, true);
  button.unmount();
});

test('every delete the audit listed goes through the two-press button', () => {
  const sites = [
    ['src/components/VoiceNoteList.tsx', /<ConfirmDeleteButton\s+onConfirm=\{\(\) => onDelete\(note\.id\)\}/, /onClick=\{\(\) => onDelete\(note\.id\)\}/],
    ['src/components/NotesTabContent.tsx', /<ConfirmDeleteButton\s+onConfirm=\{onDelete\}\s+stopPropagation\s+label="Delete note"/, /onClick=\{\(e\) => \{ e\.stopPropagation\(\); onDelete\(\); \}\}/],
    ['src/components/NotesTabContent.tsx', /<ConfirmDeleteButton\s+onConfirm=\{onDelete\}\s+stopPropagation\s+label="Delete voice note"/, null],
    ['src/components/SidebarThumbnails.tsx', /<ConfirmDeleteButton\s+onConfirm=\{\(\) => \{\s+onDeleteBlankPage\(vp\.blankPage\.id\);/, /onClick=\{\(\) => \{\s+onDeleteBlankPage\(/],
    ['src/components/BottomPillBar.tsx', /<ConfirmDeleteButton\s+onConfirm=\{\(\) => \{ onDeletePageImage\?\.\(pageNumber, img\.id\); \}\}/, /onClick=\{\(\) => \{ onDeletePageImage\?\.\(/],
    ['src/app/(app)/community/page.tsx', /<ConfirmDeleteButton\s+onConfirm=\{\(\) => \{ void onDeleteComment\(post\.id, c\.id\); \}\}/, /onClick=\{\(\) => onDeleteComment\(/],
    ['src/app/(app)/community/page.tsx', /<ConfirmDeleteButton\s+onConfirm=\{\(\) => \{ setMenuOpen\(false\); onDelete\(post\.id\); \}\}/, /onClick=\{\(\) => \{ setMenuOpen\(false\); onDelete\(post\.id\); \}\}/],
    ['src/app/(app)/friends/page.tsx', /<ConfirmDeleteButton\s+onConfirm=\{\(\) => \{ setMenuOpen\(false\); onRemove\(f\.friendshipId, f\.userId\); \}\}/, /onClick=\{\(\) => \{ setMenuOpen\(false\); onRemove\(/],
  ];
  for (const [file, uses, oldOneClick] of sites) {
    const source = read(file);
    assert.match(source, uses, `${file} should use the two-press button`);
    if (oldOneClick) assert.doesNotMatch(source, oldOneClick, `${file} still deletes on one press`);
  }
});

// ── public text ─────────────────────────────────────────────────────────────
test('the free card does not promise study rooms, which Free accounts cannot join', () => {
  const { PLAN_LIMITS } = loadSource('src/lib/planLimits.ts');
  assert.equal(PLAN_LIMITS.free.canCreateRooms, false);
  const hero = read('src/components/LandingHero.tsx');
  const freeCard = hero.slice(hero.indexOf('No credit card required'));
  assert.doesNotMatch(freeCard.slice(0, freeCard.indexOf('</ul>')), /study room/i);
});

test('the sign-in page does not say everything syncs: PDF files stay on the device', () => {
  assert.doesNotMatch(read('src/app/login/page.tsx'), /Sync across all your devices/);
  // The app itself says so when a document is opened on another device.
  assert.match(read('src/lib/i18n.ts'), /PDF files stay on the device you uploaded them from/);
});

test('the pricing text names the limits the code enforces', () => {
  const { PLAN_LIMITS, ROOM_DURATION_HOURS } = loadSource('src/lib/planLimits.ts');
  const i18n = read('src/lib/i18n.ts');
  const day = PLAN_LIMITS.premium.aiRequestsPerDay;
  const month = PLAN_LIMITS.premium.aiRequestsPerMonth;
  // English and Arabic, Premium: the daily AI limit next to the monthly one.
  assert.match(i18n, new RegExp(`price_prem_f4: 'AI \\(${month} requests/month, up to ${day} a day\\)'`));
  assert.match(i18n, new RegExp(`price_prem_f4: '[^']*${month}[^']*${day}[^']*'`, 'g'));
  assert.equal(i18n.match(new RegExp(`price_prem_f4: '[^']*${day}[^']*'`, 'g')).length, 2);
  // Rooms close after a fixed time, on both paid plans, in both languages.
  for (const key of ['price_prem_f5', 'price_pro_f4']) {
    assert.equal(i18n.match(new RegExp(`${key}: '[^']*${ROOM_DURATION_HOURS}[^']*'`, 'g')).length, 2, key);
  }
  // Room PDFs use the same storage as voice notes.
  for (const key of ['price_prem_f2', 'price_pro_f2']) {
    assert.match(i18n, new RegExp(`${key}: '[^']*room PDFs'`), key);
    assert.match(i18n, new RegExp(`${key}: '[^']*ملفات الغرف'`), key);
  }
  // The landing page's short list too.
  assert.match(read('src/app/page.tsx'), new RegExp(`AI \\(${month} req/month, ${day} a day\\)`));
  // The device limit and the room time, from the same constants the code uses.
  const pricing = read('src/app/pricing/page.tsx');
  assert.match(pricing, /up to \{MAX_ACTIVE_DEVICES\} devices at the same time/);
  assert.match(pricing, /stays open for \{ROOM_DURATION_HOURS\} hours/);
});

// ── repository ──────────────────────────────────────────────────────────────
test('the paid plans promise nothing that the product has no way to deliver', () => {
  // "Priority support" and "Early access to new features" were listed on the
  // paid plans. Nothing in the product tells support requests apart by plan or
  // releases a feature to some plans first. Put a line back only together with
  // the thing it promises.
  const public_ = ['src/app/page.tsx', 'src/app/pricing/page.tsx', 'src/components/LandingHero.tsx', 'src/lib/i18n.ts']
    .map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  assert.doesNotMatch(public_, /priority support/i);
  assert.doesNotMatch(public_, /early access/i);
  assert.doesNotMatch(public_, /دعم أولوي|وصول مبكر/);
  // Every feature line the pricing page asks for exists in both languages.
  const pricing = fs.readFileSync('src/app/pricing/page.tsx', 'utf8');
  const i18n = fs.readFileSync('src/lib/i18n.ts', 'utf8');
  const keys = [...pricing.matchAll(/'(price_(?:prem|pro)_f\d+)'/g)].map((m) => m[1]);
  assert.ok(keys.length >= 10);
  for (const key of keys) assert.equal(i18n.split(`  ${key}: `).length - 1, 2, `${key} is defined once per language`);
});

test('the local agent settings file is ignored and not tracked', (t) => {
  assert.match(read('.gitignore'), /^\.claude\/settings\.local\.json$/m);
  let tracked;
  try { tracked = execFileSync('git', ['ls-files', '.claude/settings.local.json'], { cwd: ROOT, encoding: 'utf8' }); }
  catch { t.skip('not a git checkout'); return; }
  assert.equal(tracked.trim(), '');
});
