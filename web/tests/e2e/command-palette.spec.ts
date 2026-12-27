import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

async function palette(page: Page, query: string, lang = 'zh-Hans') {
  await page.goto(`main.html#/overview?plugins=all&still=1&lang=${lang}`);
  await expect(page.locator('main[data-route-id="overview"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.getByRole('combobox', { name: lang === 'en' ? 'Command' : '命令' });
  await input.fill(query);
  const options = page.locator('#ef-cmd-list [role="option"]');
  await expect(options.first()).toBeVisible();
  return options;
}

test('⌘K search opens the selected task', async ({ page }) => {
  const errors = collectErrors(page);
  const options = await palette(page, '周报');
  await expect(options.filter({ hasText: '交付的文件' }).first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/tasks\?.*sel=\w{16,}/);
  await expect(page.getByRole('region', { name: '详情' }).getByRole('heading', { level: 2 })).toBeVisible();
  expect(errors).toEqual([]);
});

test('arrow keys keep their selection as the list scrolls under a stationary pointer', async ({ page }) => {
  const options = await palette(page, '', 'en');
  await options.nth(1).hover();
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
  // Enter would run the wrong command if the row sliding under the pointer took the selection.
  for (let i = 1; i < 10; i++) await page.keyboard.press('ArrowDown');
  await expect(options.nth(10)).toBeInViewport();
  await expect(options.nth(10)).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('combobox', { name: 'Command' }).fill('e');
  await expect(options.first()).toHaveAttribute('aria-selected', 'true');
  await expect(options.first()).toBeInViewport({ ratio: 1 });
});

test('⌘N opens the chat with the focus in its box, and keeps what was typed in the box and in ⌘K', async ({ page }) => {
  const errors = collectErrors(page);
  const box = page.getByRole('textbox', { name: '消息' });
  await palette(page, '整理会议纪要');
  await page.keyboard.press('ControlOrMeta+n');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('整理会议纪要');
  await page.evaluate(() => (location.hash = '#/tasks?plugins=all&still=1'));
  await expect(page.locator('[data-page="tasks"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+n');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('整理会议纪要');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: '命令' }).fill('明天要');
  await page.keyboard.press('ControlOrMeta+n');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('整理会议纪要\n明天要');
  expect(errors).toEqual([]);
});
