import { expect, test } from '@playwright/test';

test('the computer-use banner sits above the page content with one stop button', async ({ page }) => {
  await page.goto('main.html#/overview?still=1&demo=computer-use');
  const banner = page.getByRole('status').filter({ hasText: '电脑操作进行中' });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('已允许：观察控件、执行操作');
  await expect(banner.getByRole('button', { name: '停止' })).toBeVisible();
  const header = await page.locator('[data-shell="content"]').boundingBox();
  const box = await banner.boundingBox();
  expect(box !== null && header !== null && box.y + box.height <= header.y).toBe(true);
  // 简报's sheet runs on under the top; the banner stays below the top's keys.
  const top = await page.getByRole('navigation', { name: '主导航' }).boundingBox();
  expect(box !== null && top !== null && box.y >= top.y + top.height).toBe(true);
});
