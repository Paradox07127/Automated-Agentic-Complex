import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

test('another engine is saved at once and can be undone', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/settings?plugins=all&group=kernel&item=kernel&still=1');
  const table = page.locator('#set-kernel');
  await table.getByRole('radio', { name: /^Pi/ }).click();
  await expect(page.getByText('已改用 Pi')).toBeVisible();
  await expect(table.getByRole('radio', { name: /^Pi/ })).toBeChecked();
  await page.getByRole('button', { name: '撤销' }).click();
  await expect(table.getByRole('radio', { name: /^Codex/ })).toBeChecked();
  expect(errors).toEqual([]);
});
