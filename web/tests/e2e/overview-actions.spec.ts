import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

test('overview action band: 快速输入 names its saved hotkey, it and 屏幕识读 run the desktop ops and say so, 命令面板 opens', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  const band = page.getByRole('toolbar', { name: '常用操作' });
  await expect(band.getByRole('button', { name: /^快速输入/ })).toContainText('⌃Space');
  await expect(band).not.toContainText('⌃⌥Space');
  const done = { 快速输入: '已打开快速输入', 屏幕识读: '正在识读前台窗口' };
  for (const [name, toast] of Object.entries(done)) {
    await band.getByRole('button', { name: new RegExp(`^${name}`) }).click();
    await expect(page.getByText(toast)).toBeVisible();
  }
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '免打扰' }).click();
  await expect(page.getByRole('menuitem', { name: /暂停观察 1 小时/ })).not.toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await band.getByRole('button', { name: /^命令面板/ }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(errors).toEqual([]);
});

test('overview: expired approvals leave the 01 count and the card moves to the next open item', async ({ page }) => {
  const errors = collectErrors(page);
  await page.clock.install();
  await page.goto('main.html#/overview?plugins=all');
  const sec = page.locator('section[aria-label="待处理"]');
  const head = sec.locator('[data-stub="SecHead"]');
  await expect(head).toContainText('[5]');
  await page.clock.fastForward(30_000);
  await expect(head).toContainText('[4]');
  await expect(sec.locator('[data-pending-row]')).toHaveCount(3);
  await page.clock.fastForward(32_000);
  await expect(head).toContainText('[2]');
  await expect(sec.locator('[data-stub="ApprovalCard"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});
