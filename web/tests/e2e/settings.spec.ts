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

test('every page tab lights up under the pointer', async ({ page }) => {
  await page.goto('main.html#/settings?plugins=all&group=general&still=1');
  const others = page.locator('nav').getByRole('tab', { selected: false });
  await expect(others).toHaveCount(7);
  for (const tab of await others.all()) {
    await tab.hover();
    await expect(tab).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
});
