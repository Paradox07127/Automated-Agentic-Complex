import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

test('a reading in the outbound flow jumps to its setting row', async ({ page }) => {
  await page.goto('main.html#/settings?plugins=all&group=privacy&still=1');
  await page.getByRole('region', { name: '外发总览' }).getByRole('button', { name: /^截图（.*：送到模型服务，前往设置$/ }).click();
  await expect(page).toHaveURL(/item=shot/);
  await expect(page.locator('#set-shot')).toBeInViewport();
});

test('an unapplied kernel change can be undone from the bottom bar', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/settings?plugins=all&group=kernel&demo=draft&still=1');
  const bar = page.getByRole('region', { name: '未应用的改动' });
  await expect(bar).toBeInViewport();
  await bar.getByRole('button', { name: '撤销' }).click();
  await expect(bar).toHaveCount(0);
  expect(errors).toEqual([]);
});
