import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';
import { CODE_REVIEW } from '../../src/mock/fixtures/ids';

test('a coding task waiting for 验收 settles in the detail', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto(`main.html#/tasks?sel=${encodeURIComponent(CODE_REVIEW)}&demo=code-review&plugins=all&still=1`);
  const detail = page.getByRole('region', { name: '详情' });
  await expect(detail.getByRole('heading', { name: '验收智能体结果' }).locator('..')).toContainText('没有设置检查命令');
  const bar = page.locator('[data-tasks-bar]');
  await expect(bar.getByRole('button', { name: '驳回' })).toBeVisible();
  await expect(detail).not.toContainText('no_verify_cmd');
  await bar.getByRole('button', { name: '验收' }).click();
  await expect(page.getByText(/已验收「/)).toBeVisible();
  expect(errors).toEqual([]);
});
