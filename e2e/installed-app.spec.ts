import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { expect, test } from '@playwright/test';

// The app installed to the home screen: can it be installed, and what does it
// show when there is no connection.

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png',
};
// Stands in for any page of the app: like the real layout, it registers the service worker.
const APP_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>App page</title><link rel="manifest" href="/manifest.json"></head>
<body><h1>App page</h1><script>navigator.serviceWorker.register('/sw.js')</script></body></html>`;

/** A web server for the files in public/ that can be switched off and on again, like a connection. */
async function startSite() {
  let server: http.Server;
  let port = 0;
  const sockets = new Set<Socket>();
  const listen = () => new Promise<void>((resolve) => {
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      const file = path.join(PUBLIC_DIR, pathname);
      if (file.startsWith(PUBLIC_DIR) && existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
        createReadStream(file).pipe(res);
      } else {
        res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store' });
        res.end(APP_PAGE);
      }
    });
    server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    server.listen(port, '127.0.0.1', () => { port = (server.address() as AddressInfo).port; resolve(); });
  });
  await listen();
  return {
    get url() { return `http://127.0.0.1:${port}`; },
    goOffline: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
    goOnline: listen,
  };
}

/** Width and height of a PNG file, read from its header. */
function pngSize(file: string) {
  const header = readFileSync(file).subarray(0, 24);
  return `${header.readUInt32BE(16)}x${header.readUInt32BE(20)}`;
}

test('the manifest describes an app that opens on the workspace, with icons of the sizes it promises', () => {
  const manifest = JSON.parse(readFileSync(path.join(PUBLIC_DIR, 'manifest.json'), 'utf8'));
  expect(manifest.start_url).toBe('/workspace');
  expect(manifest.scope).toBe('/');
  expect(manifest.display).toBe('standalone');
  expect(manifest.name).toBeTruthy();
  for (const icon of manifest.icons) {
    expect(pngSize(path.join(PUBLIC_DIR, icon.src)), icon.src).toBe(icon.sizes);
  }
  const sizes = manifest.icons.map((icon: { sizes: string; purpose: string }) => `${icon.sizes} ${icon.purpose}`);
  expect(sizes).toEqual(expect.arrayContaining(['192x192 any', '512x512 any', '512x512 maskable']));
  // iPad and iPhone take the home screen icon from this file, not from the manifest.
  expect(pngSize(path.join(PUBLIC_DIR, 'apple-touch-icon.png'))).toBe('180x180');
});

test('the browser finds the manifest from a page of the app and reads it without complaints', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium can be asked what it read from the manifest');
  await page.goto('/login', { waitUntil: 'load' });
  const browser = await context.newCDPSession(page);
  const { url, errors, data } = await browser.send('Page.getAppManifest');
  expect(url).toBe(new URL('/manifest.json', page.url()).href);
  expect(errors).toEqual([]);
  expect(JSON.parse(data!).start_url).toBe('/workspace');
  // Whether the browser then offers "Install" cannot be asked of a test browser:
  // it answers "no problems" for any page. That part needs a real device.
});

test('without a connection the installed app shows its own page, and comes back when the connection does', async ({ page }) => {
  const site = await startSite();
  try {
    await page.goto(`${site.url}/workspace`);
    await expect(page.getByRole('heading', { name: 'App page' })).toBeVisible();
    // Wait until the service worker has taken control and stored the offline page.
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await expect.poll(() => page.evaluate(async () => Boolean(await caches.match('/offline.html')))).toBe(true);
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    await site.goOffline();
    await page.goto(`${site.url}/workspace`);
    await expect(page.getByRole('heading', { name: 'No connection' })).toBeVisible();
    const retry = page.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeVisible();
    const box = await retry.boundingBox();
    expect(box!.height, 'big enough for a finger').toBeGreaterThanOrEqual(44);
    // The icon comes from the cache too: no broken image.
    expect(await page.evaluate(() => [...document.images].every((image) => image.complete && image.naturalWidth > 0))).toBe(true);

    // Still offline: trying again shows the same page, not the browser's error screen.
    await retry.click();
    await expect(page.getByRole('heading', { name: 'No connection' })).toBeVisible();

    await site.goOnline();
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'App page' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/workspace');
  } finally {
    await site.goOffline().catch(() => {});
  }
});
