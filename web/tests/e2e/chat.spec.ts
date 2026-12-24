import { expect, test } from '@playwright/test';

test('a line of 8000 characters that failed to send leaves 重新发送 and the input in view', async ({ page }) => {
  await page.goto('main.html#/chat?plugins=all&still=1&demo=sendfail');
  const thread = page.getByRole('region', { name: '消息' });
  const box = thread.getByRole('textbox', { name: '消息' });
  await box.fill('长'.repeat(8000));
  await box.press('Enter');
  await expect(thread.getByRole('alert').filter({ hasText: '长长长' })).toBeVisible();
  await expect(thread.getByRole('button', { name: '重新发送' })).toBeInViewport();
  await expect(page.getByRole('button', { name: /前往配置/ })).toBeVisible();
  await expect(box).toBeInViewport();
});
