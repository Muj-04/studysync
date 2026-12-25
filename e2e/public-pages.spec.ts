import { expect, test, type Page } from '@playwright/test';

// What somebody sees before signing in, at iPad, iPhone and desktop sizes.

const PUBLIC_PAGES = ['/', '/pricing', '/login', '/register', '/forgot-password', '/privacy', '/terms'];

// From src/lib/accessPolicy.ts: pages that need an account.
const PRIVATE_PAGES = ['/workspace', '/dashboard', '/library', '/community', '/friends', '/settings', '/flashcards', '/study-rooms'];

/** How far the page can be scrolled sideways, in pixels. A page that fits has 0. */
async function sidewaysScroll(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  return page.evaluate(() => {
    const root = document.documentElement;
    return Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth;
  });
}

for (const path of PUBLIC_PAGES) {
  test(`${path} opens, fits the width of the screen and throws no errors`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    const response = await page.goto(path, { waitUntil: 'load' });
    expect(response?.status()).toBe(200);
    // Some pages hide a decorative heading on narrow screens: any heading that shows will do.
    await expect(page.locator('h1:visible, h2:visible').first()).toBeVisible();

    expect(await sidewaysScroll(page), 'the page is wider than the screen').toBeLessThanOrEqual(1);
    expect(errors).toEqual([]);
  });
}

test('pages that need an account send a signed-out visitor to the login page, and remember where they were going', async ({ page }) => {
  for (const path of PRIVATE_PAGES) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    const url = new URL(page.url());
    expect(url.pathname, path).toBe('/login');
    expect(url.searchParams.get('redirect'), path).toBe(path);
  }
});

test('every page carries what a phone or tablet needs to install the app', async ({ page }) => {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', /manifest\.json/);
  await expect(page.locator('link[rel="apple-touch-icon"]').first()).toHaveAttribute('href', /apple-touch-icon/);
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute('content', /width=device-width/);

  for (const selector of ['link[rel="manifest"]', 'link[rel="apple-touch-icon"]']) {
    const href = await page.locator(selector).first().getAttribute('href');
    const response = await page.request.get(href!);
    expect(response.status(), href!).toBe(200);
  }
});

test('the pricing page shows the monthly prices, and the yearly ones after switching', async ({ page }) => {
  await page.goto('/pricing', { waitUntil: 'load' });
  const prices = page.locator('.plan-price strong');
  await expect(prices).toHaveText(['$0', '$4.99', '$13.99']);
  await page.getByRole('button', { name: /^Yearly/ }).click();
  // The numbers count up or down for a moment before they settle.
  await expect(prices).toHaveText(['$0', '$39', '$109']);
  await expect(page.locator('.monthly-equivalent')).toHaveText([/\$3\.25\/mo/, /\$9\.08\/mo/]);
});
