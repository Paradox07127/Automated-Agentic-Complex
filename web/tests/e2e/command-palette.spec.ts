import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

async function palette(page: Page, query: string) {
  await page.goto('main.html#/overview?plugins=all&still=1');
  await expect(page.locator('main[data-route-id="overview"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.getByRole('combobox', { name: '命令' });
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
  await expect(page).toHaveURL(/#\/tasks\?.*sel=(job|task)%3A[\w-]+/);
  await expect(page.getByRole('region', { name: '详情' }).getByRole('heading', { level: 2 })).toBeVisible();
  expect(errors).toEqual([]);
});

test('⌘1–3 switch pages, and ⌘, opens settings', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await expect(page.locator('main[data-route-id="overview"]')).toBeVisible();
  const pages = ['overview', 'chat', 'memory'];
  for (const [i, id] of [...pages.entries()].reverse()) {
    await page.keyboard.press(`ControlOrMeta+${i + 1}`);
    await expect(page.locator(`main[data-route-id="${id}"]`)).toBeVisible();
  }
  await page.keyboard.press('ControlOrMeta+,');
  await expect(page.locator('main[data-route-id="settings"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test('⌘N opens the chat with the focus in its box, and keeps what was typed in the box and in ⌘K', async ({ page }) => {
  const errors = collectErrors(page);
  const box = page.getByRole('textbox', { name: '消息' });
  await palette(page, '整理会议纪要');
  await page.keyboard.press('ControlOrMeta+n');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('整理会议纪要');
  await page.keyboard.press('ControlOrMeta+5');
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
