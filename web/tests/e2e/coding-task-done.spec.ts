import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';
import { CODE_DONE } from '../../src/mock/fixtures/ids';

test('a finished coding task asks for nothing in the detail', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto(`main.html#/tasks?sel=${encodeURIComponent(CODE_DONE)}&demo=code-ended&plugins=all&still=1`);
  const detail = page.getByRole('region', { name: '详情' });
  await expect(detail.getByText('已完成', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^(接受|驳回|验收)/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});
