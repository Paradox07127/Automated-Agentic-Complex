import { expect, test, type Page } from '@playwright/test';

// The shared frame pieces in the component catalog: one cell size for every tab variant, Fold and ExpandRow from the keyboard.

const open = async (page: Page, c: string, d: string) => {
  await page.goto(`tests/fixtures/catalog/index.html#?c=${c}&d=${d}&still=1`);
  await expect(page.locator(`[data-stub="${c}"]`).first()).toBeVisible();
};

test('GameTable rows sit on the header columns', async ({ page }) => {
  await open(page, 'GameTable', 'records');
  const table = page.locator('[data-stub="GameTable"]');
  const heads = await table.locator(':scope > div:first-child > span').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  const cells = await table.locator('[data-stub="ExpandRow"] [role="button"]').first().locator(':scope > *').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  // After the centred chevron, each cell starts where its column name starts.
  expect(cells.slice(1)).toEqual(heads.slice(1, cells.length));
});
