import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

test('interactions: pick a motion, preview on the desktop', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/character?still=1&pane=motion');
  const stage = page.locator('[data-stage]');
  await page.locator('[data-motion="wave"]').getByRole('button', { pressed: false }).click();
  await expect(page.locator('[data-motion="wave"]')).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: /桌面预览/ }).click();
  await expect(stage.getByRole('status')).toContainText('挥手');
  expect(errors).toEqual([]);
});
