import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

// Fix buttons beside a failure (protocol/errors/errors.json `actions`): a nav fix jumps, an op fix runs and toasts.

test('a failed send under the model banner adds no fix the banner already offers', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/chat?demo=sendfail&still=1');
  await page.getByRole('textbox', { name: '消息' }).fill('把今天的提交整理一下');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  // The fake bridge refuses a sendfail send with no_llm, whose fixes are the banner's 重新检测 and 前往配置.
  const row = page.getByRole('alert').filter({ hasText: '把今天的提交整理一下' });
  await expect(row).toContainText('发送失败');
  await expect(page.getByRole('button', { name: /前往配置/ })).toBeVisible();
  await expect(row.locator('[data-stub="FixActions"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('打开内核设置 jumps to 设置 › AI 引擎', async ({ page }) => {
  await page.goto('tests/fixtures/catalog/index.html#?c=FixCard&d=nav&still=1');
  const card = page.locator('[data-stub="FixCard"]');
  await expect(card).toContainText('对话用的模型账号登录已过期');
  await expect(card.getByRole('button', { name: '重新测试模型连接' })).toBeVisible();
  await card.getByRole('button', { name: /打开内核设置/ }).click();
  await expect(page).toHaveURL(/#\/settings\?group=kernel&item=kcur&focus=set-kcur/);
});
