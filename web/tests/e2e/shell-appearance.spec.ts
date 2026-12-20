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

test("Q and E step through the page's own tabs and wrap, do nothing while typing, and Esc goes home", async ({ page }) => {
  await page.goto('main.html#/settings?still=1');
  const tabs = page.getByRole('tablist', { name: '设置分组' });
  const selected = () => tabs.getByRole('tab', { selected: true });
  const all = await tabs.getByRole('tab').evaluateAll((els) => els.map((e) => e.getAttribute('title')!));
  await expect(selected()).toHaveAttribute('title', all[0]!);
  await page.keyboard.press('e');
  await expect(selected()).toHaveAttribute('title', all[1]!);
  await page.keyboard.press('q');
  await page.keyboard.press('q');
  await expect(selected()).toHaveAttribute('title', all.at(-1)!);
  await page.keyboard.press('e');
  await expect(selected()).toHaveAttribute('title', all[0]!);
  await expect(page.locator('main[data-route-id="settings"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
  await page.goto('main.html#/chat?plugins=all&still=1');
  const input = page.getByRole('textbox', { name: '消息' });
  await input.click();
  await page.keyboard.type('qe');
  await page.keyboard.press('Escape');
  await expect(page.locator('main[data-route-id="chat"]')).toBeVisible();
  await expect(input).toHaveValue('qe');
});
