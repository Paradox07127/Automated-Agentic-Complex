import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { collectErrors, settle } from './shots.ts';

// Start a fresh app on each registered page. Exercising a single route at a time also catches lazy-load failures.
const pages = fileURLToPath(new URL('../../src/pages/', import.meta.url));

for (const id of readdirSync(pages).filter((name) => existsSync(`${pages}${name}/route.ts`))) {
  test(`${id} opens without a page error`, async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto(`main.html#/${id}?plugins=all&still=1`);
    const main = page.locator(`main[data-route-id="${id}"]`);
    await expect(main).toBeVisible();
    await settle(page);
    await expect(main).toContainText(/\S/);
    expect(errors).toEqual([]);
  });
}

test('the features page comes to rest: no animation still runs a few seconds after it opens', async ({ page }) => {
  await page.goto('main.html#/features?plugins=all&item=plugins.light_ai');
  await expect(page.locator('[data-guide="features-detail"] svg').first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length), { timeout: 15_000 }).toBe(0);
});
