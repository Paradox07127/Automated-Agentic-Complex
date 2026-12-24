import { expect, test } from '@playwright/test';

test('跳过首次设置 can be canceled with Escape or confirmed', async ({ page }) => {
  await page.goto('main.html#/onboarding');
  const bar = page.getByRole('group', { name: '首次设置操作' });
  await bar.getByRole('button', { name: '跳过首次设置' }).click();
  const paper = page.getByRole('dialog', { name: '跳过首次设置？' });
  await expect(paper).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(paper).toHaveCount(0);
  await bar.getByRole('button', { name: '跳过首次设置' }).click();
  await page.getByRole('dialog', { name: '跳过首次设置？' }).getByRole('button', { name: '跳过' }).click();
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
});
