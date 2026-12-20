import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { collectErrors, saveShot, settle } from './shots.ts';

// Start a fresh app on each registered page. Exercising a single route at a time also catches lazy-load failures.
const pages = fileURLToPath(new URL('../../src/pages/', import.meta.url));
const shots = fileURLToPath(new URL('../../.shots/', import.meta.url));

for (const id of readdirSync(pages).filter((name) => existsSync(`${pages}${name}/route.ts`))) {
  test(`${id} opens without a page error`, async ({ page }, info) => {
    const errors = collectErrors(page);
    await page.goto(`main.html#/${id}?plugins=all&still=1`);
    const main = page.locator(`main[data-route-id="${id}"]`);
    await expect(main).toBeVisible();
    await settle(page);
    await expect(main).toContainText(/\S/);
    expect(errors).toEqual([]);
    await saveShot(page, { path: `${shots}${info.project.name}/${id}.png` });
  });
}
