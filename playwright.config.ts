import { defineConfig, devices } from '@playwright/test';

// Browser checks. They run against a production build of the app (`next build`
// first), signed out, with placeholder settings: no database and no secrets.
//
//   npx playwright install chromium webkit   (once)
//   npm run build && npm run test:browser
//
// The iPad and iPhone projects use WebKit, the engine behind Safari, which is
// what an app installed to the home screen runs in.
const PORT = Number(process.env.E2E_PORT ?? 3100);
const PLACEHOLDERS = {
  NEXT_PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder-anon-key',
  NEXT_TELEMETRY_DISABLED: '1',
};

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'ipad-portrait', use: { ...devices['iPad Pro 11'] }, testMatch: /public-pages/ },
    { name: 'ipad-landscape', use: { ...devices['iPad Pro 11 landscape'] }, testMatch: /public-pages/ },
    { name: 'ipad-mini', use: { ...devices['iPad Mini'] }, testMatch: /public-pages/ },
    { name: 'iphone', use: { ...devices['iPhone 13'] }, testMatch: /public-pages/ },
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } }, testMatch: /public-pages/ },
    // Installing and working offline are checked in Chromium, which can report
    // why an app is not installable.
    { name: 'installed-app', use: { ...devices['Desktop Chrome'], viewport: { width: 820, height: 1180 }, hasTouch: true }, testMatch: /installed-app/ },
    { name: 'installed-app-ipad', use: { ...devices['iPad Pro 11'] }, testMatch: /installed-app/ },
  ],
  webServer: {
    command: `npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}/login`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: PLACEHOLDERS,
  },
});
