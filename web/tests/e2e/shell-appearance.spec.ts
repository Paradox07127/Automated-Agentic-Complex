import { expect, test, type Page } from '@playwright/test';

// Main and the desktop panels follow the system appearance.

const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);

for (const [entry, ready] of [
  ['main.html#/overview?still=1', 'main[data-route-id="overview"]'],
  ['stack.html#/bubble?demo=thought&still=1', '[data-surface-root="bubble"]'],
] as const) {
  test(`${entry.split('#')[0]} data-theme follows the system appearance while open`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(entry);
    await expect(page.locator(ready)).toBeAttached();
    await expect.poll(() => theme(page)).toBe('dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => theme(page)).toBe('light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => theme(page)).toBe('dark');
  });
}
