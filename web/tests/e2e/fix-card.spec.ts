import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

test('a failed send keeps the message visible with access to model settings', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/chat?demo=sendfail&still=1');
  const box = page.getByRole('textbox', { name: '消息' });
  await box.fill('把今天的提交整理一下');
  await box.press('Enter');
  // The fake bridge refuses a sendfail send with no_llm, whose fixes are the banner's 重新检测 and 前往配置.
  const row = page.getByRole('alert').filter({ hasText: '把今天的提交整理一下' });
  await expect(row).toContainText('发送失败');
  await expect(page.getByRole('button', { name: /前往配置/ })).toBeVisible();
  expect(errors).toEqual([]);
});
