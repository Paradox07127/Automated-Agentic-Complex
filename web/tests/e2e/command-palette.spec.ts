import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

async function palette(page: Page, query: string) {
  await page.goto('main.html#/overview?plugins=all&still=1');
  await expect(page.locator('main[data-route-id="overview"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.getByRole('combobox', { name: '命令' });
  await expect(input).toHaveAttribute('placeholder', '搜索任务、记忆、交付，或输入动作…');
  await input.fill(query);
  const options = page.locator('#ef-cmd-list [role="option"]');
  await expect(options.first()).toBeVisible();
  await expect(page.locator('#ef-cmd-list')).not.toContainText('没有匹配的结果');
  return options;
}

test('⌘K 「周报」 finds tasks, memory and deliveries, offers 直接做, and lands on sel=', async ({ page }) => {
  const errors = collectErrors(page);
  const options = await palette(page, '周报');
  const list = page.locator('#ef-cmd-list');
  await expect(list).toContainText(/找到 \d+ 项/);
  await expect(list).toContainText('直接做');
  await expect(options.filter({ hasText: '交付的文件' }).first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/tasks\?.*sel=(job|task)%3A[\w-]+/);
  await expect(page.getByRole('region', { name: '详情' }).getByRole('heading', { level: 2 })).toBeVisible();
  expect(errors).toEqual([]);
});

test('⌘K 「屏幕识读」 runs the desktop look and says so', async ({ page }) => {
  const errors = collectErrors(page);
  const options = await palette(page, '屏幕识读');
  const look = options.filter({ hasText: '屏幕识读' }).first();
  await expect(look).not.toHaveAttribute('aria-disabled', 'true');
  await expect(look).toContainText('识读前台窗口');
  await expect(options.first()).toContainText('屏幕识读');
  await page.keyboard.press('Enter');
  await expect(page.locator('#ef-cmd-list')).toHaveCount(0);
  await expect(page.getByText('正在识读前台窗口')).toBeVisible();
  expect(errors).toEqual([]);
});

test('⌘K 「内核」 re-checks the kernel and lands on the settings kernel row', async ({ page }) => {
  const errors = collectErrors(page);
  const options = await palette(page, '内核');
  await expect(options.first()).toContainText('重新检测内核');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/settings\?.*group=kernel.*item=kcur/);
  await expect(page.locator('[data-nav-hl]')).toHaveAttribute('data-nav-target', 'set-kcur');
  await expect(page.getByText(/^已重新检测：/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('⌘K\'s veil does not blur while the shell reduces transparency', async ({ page }) => {
  const errors = collectErrors(page);
  await palette(page, '内核');
  const veil = page.locator('[data-part="veil"]');
  await expect(veil).not.toHaveCSS('backdrop-filter', 'none');
  await page.evaluate(() => document.documentElement.setAttribute('data-reduce-transparency', ''));
  await expect(veil).toHaveCSS('backdrop-filter', 'none');
  expect(errors).toEqual([]);
});

test('⌘1–3 switch pages and ⌘, opens settings in the web layer', async ({ page }) => {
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
  await expect(page).toHaveURL(/still=1/);
  expect(errors).toEqual([]);
});
