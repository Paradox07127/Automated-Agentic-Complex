import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

const mail = (page: Page) => page.locator('main[data-route-id="inbox"]');

test('the 信箱 key on 主页 opens the messages; once they and the mails are read its count is gone', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/home');
  await page.getByRole('button', { name: '信箱，3 封未读' }).click();
  await expect(mail(page)).toBeVisible();
  await mail(page).getByRole('button', { name: '全部已读' }).click();
  await mail(page).getByRole('tab', { name: '更新' }).click();
  await expect(mail(page).locator('[data-stub="VersionMail"][data-on]')).toHaveCount(1);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '回主页' }).click();
  await expect(page.getByRole('button', { name: '信箱', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
