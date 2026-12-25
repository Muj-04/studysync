// Tablet layout (an iPad, also installed to the home screen): the document
// keeps the width, the tool bar keeps its buttons, panels resize by touch.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSource } = require('./load-source.cjs');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const layout = loadSource('src/lib/screenLayout.ts');

// Width in CSS pixels of each iPad, portrait and landscape.
const IPADS = {
  mini:    [744, 1133],
  ipad102: [810, 1080],
  air:     [820, 1180],
  pro11:   [834, 1194],
  pro129:  [1024, 1366],
};
const RAIL_ICONS = 64, RAIL_FULL = 220, PAGES = 256, TOOLS = 220, HANDLES = 24;

test('in portrait every iPad opens the side panels over the page', () => {
  for (const [name, [portrait]] of Object.entries(IPADS)) {
    assert.equal(layout.panelsOpenOverPage(portrait), true, name);
  }
});

test('in portrait the document gets nearly the whole screen, not about 120 px', () => {
  for (const [name, [portrait]] of Object.entries(IPADS)) {
    if (portrait < layout.PHONE_BELOW) continue; // the mini uses the phone layout: full width
    assert.equal(layout.menuStartsAsIcons(portrait, true), true, name);
    const documentWidth = portrait - RAIL_ICONS; // panels are over the page, not beside it
    assert.ok(documentWidth >= 700, `${name}: ${documentWidth}px`);
  }
  // What it was: the desktop layout on an 820 px iPad.
  assert.ok(820 - RAIL_FULL - PAGES - TOOLS - 8 < 130);
});

test('in landscape the panels sit beside the page and still leave it room', () => {
  for (const [name, [, landscape]] of Object.entries(IPADS)) {
    if (layout.panelsOpenOverPage(landscape)) continue; // the 10.2" iPad keeps the overlay
    const rail = layout.menuStartsAsIcons(landscape, true) ? RAIL_ICONS : RAIL_FULL;
    const documentWidth = landscape - rail - PAGES - TOOLS - HANDLES;
    // The smallest case is the iPad mini: 569 px. Before, an iPad Air had 468 px here.
    assert.ok(documentWidth >= 560, `${name}: ${documentWidth}px with both panels open`);
  }
});

test('a desktop window is laid out as before', () => {
  for (const width of [1100, 1280, 1366, 1440, 1920]) {
    assert.equal(layout.panelsOpenOverPage(width), false, String(width));
    assert.equal(layout.menuStartsAsIcons(width, false), false, String(width));
  }
  // A narrow desktop window gets the tablet layout too.
  assert.equal(layout.panelsOpenOverPage(1000), true);
  assert.equal(layout.menuStartsAsIcons(1000, false), true);
});

test('phones keep their own layout: a drawer, not a strip of icons', () => {
  assert.equal(layout.menuStartsAsIcons(390, true), false);
  assert.equal(layout.panelsOpenOverPage(390), true);
});

test('the tool bar is scaled only when it does not fit, and never below the floor', () => {
  assert.equal(layout.toolbarScale(631, 756), 1, 'iPad portrait: fits');
  assert.equal(layout.toolbarScale(631, 663), 1, 'exactly fits');
  const landscape = layout.toolbarScale(631, 616);
  assert.ok(landscape < 1 && landscape > 0.9, String(landscape));
  assert.ok(631 * landscape <= 616 - 2 * layout.TOOLBAR_SIDE_MARGIN + 0.001, 'scaled bar fits with its margins');
  assert.equal(layout.toolbarScale(631, 300), layout.TOOLBAR_MIN_SCALE);
  // Nothing measured yet (hidden bar): leave it alone.
  assert.equal(layout.toolbarScale(0, 500), 1);
  assert.equal(layout.toolbarScale(631, 0), 1);
});

test('the workspace uses these rules for its panels', () => {
  const page = read('src/app/(app)/workspace/page.tsx');
  assert.match(page, /setOverlayPanels\(panelsOpenOverPage\(window\.innerWidth\)\)/);
  // Both panels and the backdrop follow the overlay flag, not the phone flag.
  assert.match(page, /overlayPanels && !isFullscreen && \(sidebarOpen \|\| rightPanelOpen\)/);
  assert.match(page, /sidebarOpen \? \(overlayPanels \? 'min\(85vw, 320px\)' : sidebarWidth\)/);
  assert.match(page, /rightPanelOpen \? \(overlayPanels \? 'min\(92vw, 380px\)' : rightPanelWidth\)/);
  // Turning a tablet to portrait closes the panels that were beside the page.
  assert.match(page, /if \(overlayPanels !== panelsWereOverlay\) \{\s+setPanelsWereOverlay\(overlayPanels\);\s+if \(overlayPanels\) \{\s+setSidebarOpen\(false\);\s+setRightPanelOpen\(false\);/);
  // On a tablet the open panel stays inside the workspace; on a phone it is fixed under the top bars.
  assert.match(page, /isMobile\s+\? \{ position: 'fixed' as const, top: 104, bottom: 0 \}\s+: \{ position: 'absolute' as const, top: 0, bottom: 0 \}/);
});

test('panels resize with a finger or a pencil, not only a mouse', () => {
  const hook = read('src/app/(app)/workspace/useResizablePanels.ts');
  assert.doesNotMatch(hook, /mousemove|mouseup|React\.MouseEvent/);
  assert.match(hook, /addEventListener\('pointermove', onMove\)/);
  assert.match(hook, /addEventListener\('pointerup', onUp\)/);
  assert.match(hook, /addEventListener\('pointercancel', onUp\)/);
  const page = read('src/app/(app)/workspace/page.tsx');
  assert.match(page, /onPointerDown=\{startLeftDrag\}/);
  assert.match(page, /onPointerDown=\{startRightDrag\}/);
  assert.doesNotMatch(page, /onMouseDown=\{start(Left|Right)Drag\}/);
  // Without this the browser scrolls instead of resizing.
  assert.equal(page.match(/touchAction: 'none',\s+flexShrink: 0,\s+cursor: 'col-resize'/g).length, 2);
});

test('the main menu opens on a tablet without changing the choice remembered for wide screens', () => {
  const rail = read('src/components/LeftRail.tsx');
  assert.match(rail, /const collapsed = isMobile \? false : iconsByDefault \? !openedOnTablet : storedCollapsed;/);
  assert.match(rail, /if \(iconsByDefault\) \{ setOpenedOnTablet\(\(open\) => !open\); return; \}/);
});

test('the page is drawn again when its space changes width', () => {
  const viewer = read('src/components/PDFViewer.tsx');
  assert.match(viewer, /\}, \[document\.url, document\.currentPage, zoom, fitWidth\]\);/);
  assert.match(viewer, /new ResizeObserver/);
  // offsetWidth does not change when a scrollbar appears, so drawing cannot loop.
  assert.match(viewer, /const now = el\.offsetWidth;\s+if \(now === 0 \|\| now === known\) return;/);
});

test('the tool bar measures its space and scales to it', () => {
  const bar = read('src/components/BottomPillBar.tsx');
  assert.match(bar, /setFitScale\(toolbarScale\(pill!\.offsetWidth, space\.clientWidth\)\)/);
  assert.match(bar, /transform: fitScale < 1 \? `translateX\(-50%\) scale\(\$\{fitScale\}\)` : 'translateX\(-50%\)'/);
});

// ── installed app: the offline page ─────────────────────────────────────────
const vm = require('node:vm');

// Runs public/sw.js with stand-ins for the browser's cache and network.
function serviceWorker({ online }) {
  const listeners = {};
  const stored = new Map();
  const cache = {
    addAll: async (paths) => { for (const p of paths) stored.set(p, { cachedPath: p }); },
    put: async (req, res) => { stored.set(new URL(req.url).pathname, res); },
  };
  const context = {
    URL, Promise,
    Response: { error: () => ({ networkError: true }) },
    self: {
      location: { origin: 'https://app.example' },
      addEventListener: (name, fn) => { listeners[name] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    },
    caches: {
      open: async () => cache,
      keys: async () => ['studysync-v2'],
      delete: async () => true,
      match: async (key) => stored.get(typeof key === 'string' ? key : new URL(key.url).pathname),
    },
    fetch: async (req) => { if (!online) throw new TypeError('Failed to fetch'); return { ok: true, fromNetwork: req.url, clone() { return this; } }; },
  };
  vm.runInNewContext(read('public/sw.js'), context);
  const dispatch = async (name, event) => {
    let result;
    listeners[name]({ ...event, waitUntil: (p) => { result = p; }, respondWith: (p) => { result = p; } });
    return result;
  };
  return { dispatch, stored };
}
const pageRequest = (pathname) => ({ method: 'GET', mode: 'navigate', url: 'https://app.example' + pathname });

test('without a connection the installed app shows its offline page, not the browser error', async () => {
  const sw = serviceWorker({ online: false });
  await sw.dispatch('install', {});
  assert.ok(sw.stored.has('/offline.html'), 'the offline page is cached when the app is installed');
  const response = await sw.dispatch('fetch', { request: pageRequest('/workspace') });
  assert.deepEqual(response, { cachedPath: '/offline.html' });
});

test('with a connection pages come from the network as before', async () => {
  const sw = serviceWorker({ online: true });
  await sw.dispatch('install', {});
  const response = await sw.dispatch('fetch', { request: pageRequest('/workspace') });
  assert.equal(response.fromNetwork, 'https://app.example/workspace');
  // Next.js files and API calls are left to the browser.
  assert.equal(await sw.dispatch('fetch', { request: { method: 'GET', mode: 'cors', url: 'https://app.example/api/ai' } }), undefined);
  assert.equal(await sw.dispatch('fetch', { request: { method: 'GET', mode: 'no-cors', url: 'https://app.example/_next/static/x.js' } }), undefined);
});

test('the offline page needs nothing that is not cached with it', () => {
  const page = read('public/offline.html');
  const sw = read('public/sw.js');
  const urls = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(urls, ['/icon-192.png']);
  for (const url of urls) assert.ok(sw.includes(`'${url}'`), `${url} is precached`);
  assert.doesNotMatch(page, /https?:\/\//, 'no outside fonts, scripts or styles');
  // A new cache name makes installed copies pick up the offline page.
  assert.match(sw, /const CACHE = 'studysync-v3'/);
});

// ── touch: small buttons ────────────────────────────────────────────────────
test('small buttons get a larger tap area on touch screens only', () => {
  const css = read('src/app/globals.css');
  assert.match(css, /@media \(pointer: coarse\) \{\s+\.tap-target \{ position: relative; \}\s+\.tap-target::after \{ content: ''; position: absolute; inset: -10px -4px; \}\s+\}/);
  assert.match(read('src/components/PageNavigation.tsx'), /className="tap-target"/);
  assert.match(read('src/components/PdfTopToolbar.tsx'), /className="tap-target"/);
  assert.match(read('src/components/DocTabsBar.tsx'), /className="opacity-0 group-hover:opacity-100 tap-target"/);
});

test('the installed app opens in the workspace, not on the landing page', () => {
  const manifest = JSON.parse(read('public/manifest.json'));
  // "/" is the public landing page: it shows first and then jumps to the
  // workspace. Signed out, the workspace sends to the sign-in page itself.
  assert.equal(manifest.start_url, '/workspace');
  const { protectedPaths } = loadSource('src/lib/accessPolicy.ts');
  assert.ok(protectedPaths.includes(manifest.start_url));
  // Same app as before for a device that already installed it.
  assert.equal(manifest.id, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
});
