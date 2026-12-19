import { expect, test } from '@playwright/test';

// A cleared hot key reads 未设置 and offers 更改 only.

test('清除 leaves a hot key 未设置', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('main.html#/features?plugins=all&item=hk_look&still=1');
  const row = page.locator('[data-row="hk_look"]');
  await row.getByRole('button', { name: '清除' }).click();
  await expect(row).toContainText('未设置');
  await expect(row.getByRole('button', { name: '清除' })).toHaveCount(0);
  await expect(row.getByRole('button', { name: '更改' })).toBeVisible();
  expect(errors).toEqual([]);
});
