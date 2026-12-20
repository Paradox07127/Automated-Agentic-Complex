import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

// The shell layout owns ⌘N, in 开发者模式 only (on by default in e2e builds), so one page stands for all.
test('⌘N on settings opens the 派发任务 editor on the tasks page', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/settings?plugins=all&still=1');
  await expect(page.locator('main[data-route-id="settings"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+n');
  await expect(page).toHaveURL(/#\/tasks\?/);
  await expect(page.getByRole('form', { name: '派发任务' })).toBeVisible();
  expect(errors).toEqual([]);
});
