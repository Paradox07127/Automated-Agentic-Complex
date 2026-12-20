import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';
import { CODE_REVIEW } from '../../src/mock/fixtures/ids';

const open = (page: Page, hash: string) => page.goto(`main.html#${hash}${hash.includes('?') ? '&' : '?'}still=1`);

test('a coding task waiting for 验收 settles in the detail', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, `/tasks?sel=${encodeURIComponent(CODE_REVIEW)}&demo=code-review&plugins=all`);
  const detail = page.getByRole('region', { name: '详情' });
  await expect(detail.getByRole('heading', { name: '验收智能体结果' }).locator('..')).toContainText('没有设置检查命令');
  const bar = page.locator('[data-tasks-bar]');
  await expect(bar.getByRole('button', { name: '驳回' })).toBeVisible();
  await expect(detail).not.toContainText('no_verify_cmd');
  await bar.getByRole('button', { name: '验收' }).click();
  await expect(page.getByText(/已验收「/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('a dangerous approval names its rule in words', async ({ page }) => {
  const errors = collectErrors(page);
  // The home disc decides the first waiting item, here the dangerous one.
  await open(page, '/home?plugins=all');
  const card = page.locator('main [data-g="map"]').getByRole('group', { name: /rm -rf build\// });
  await expect(card.getByText('命中危险规则：会递归删除文件夹')).toBeVisible();
  await expect(page.locator('main')).not.toContainText('rm_recursive');
  expect(errors).toEqual([]);
});
