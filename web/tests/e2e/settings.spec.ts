import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

test('an unapplied kernel change can be undone from the bottom bar', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/settings?plugins=all&group=kernel&demo=draft&still=1');
  const bar = page.getByRole('region', { name: '未应用的改动' });
  await expect(bar).toBeInViewport();
  await bar.getByRole('button', { name: '撤销' }).click();
  await expect(bar).toHaveCount(0);
  expect(errors).toEqual([]);
});
