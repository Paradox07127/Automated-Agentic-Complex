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

test("Q and E step through the page's own tabs and wrap, do nothing while typing, and Esc goes home", async ({ page }) => {
  await page.goto('main.html#/settings?still=1');
  const tabs = page.getByRole('tablist', { name: '设置分组' });
  const selected = () => tabs.getByRole('tab', { selected: true });
  const all = await tabs.getByRole('tab').evaluateAll((els) => els.map((e) => e.getAttribute('title')!));
  await expect(selected()).toHaveAttribute('title', all[0]!);
  await page.keyboard.press('e');
  await expect(selected()).toHaveAttribute('title', all[1]!);
  await page.keyboard.press('q');
  await page.keyboard.press('q');
  await expect(selected()).toHaveAttribute('title', all.at(-1)!);
  await page.keyboard.press('e');
  await expect(selected()).toHaveAttribute('title', all[0]!);
  await expect(page.locator('main[data-route-id="settings"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
  await page.goto('main.html#/chat?plugins=all&still=1');
  const input = page.getByRole('textbox', { name: '消息' });
  await input.click();
  await page.keyboard.type('qe');
  await page.keyboard.press('Escape');
  await expect(page.locator('main[data-route-id="chat"]')).toBeVisible();
  await expect(input).toHaveValue('qe');
});
