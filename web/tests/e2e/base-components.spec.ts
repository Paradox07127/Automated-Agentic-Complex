import { expect, test, type Page } from '@playwright/test';

// The new base components behave in WebKit; each demo opens from the catalog mount, tests/fixtures/catalog/index.html#?c=<Name>&d=<demo>.

const open = async (page: Page, c: string, d: string, extra = '') => {
  await page.goto('about:blank');
  await page.goto(`tests/fixtures/catalog/index.html#?c=${c}&d=${d}&still=1${extra}`);
  await expect(page.locator(`[data-demo="${c}-${d}"]`)).toBeVisible();
};

test('Dialog: a long body scrolls while the footer stays on screen', async ({ page }) => {
  await open(page, 'Dialog', 'long');
  const dialog = page.getByRole('dialog');
  const body = dialog.locator('[data-part="body"]');
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  const foot = await dialog.locator('[data-part="foot"]').boundingBox();
  const box = await dialog.boundingBox();
  expect(foot && box && foot.y + foot.height <= box.y + box.height + 0.5).toBe(true);
  expect(box?.width).toBe(560);
});

test('Table: ↑↓ move the selection, the header sticks and number cells are tnum right-aligned', async ({ page }) => {
  await open(page, 'Table', 'sticky');
  const grid = page.getByRole('grid', { name: '运行记录' });
  const rows = grid.locator('tbody tr');
  await rows.first().focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(rows.nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect(rows.nth(2)).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');

  const wrap = page.locator('[data-demo="Table-sticky"] [data-stub="Table"]');
  await wrap.evaluate((el) => {
    el.scrollTop = 120;
  });
  const head = await grid.getByRole('columnheader', { name: '任务' }).boundingBox();
  const top = await wrap.boundingBox();
  expect(Math.round(head?.y ?? -1)).toBe(Math.round(top?.y ?? -2));

  const num = grid.locator('tbody td[data-num]').first();
  const style = await num.evaluate((el) => ({ align: getComputedStyle(el).textAlign, nums: getComputedStyle(el).fontVariantNumeric }));
  expect(style).toEqual({ align: 'right', nums: 'tabular-nums' });
});
