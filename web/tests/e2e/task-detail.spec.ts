import { expect, test } from '@playwright/test';
import { T2 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

test('approval: Esc outside the approval card only leaves; on the card it denies, as its 拒绝 key says', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto(`main.html#/tasks?plugins=all&sel=${encodeURIComponent(T2)}&still=1`);
  await page.locator(`[data-row="${T2}"]`).focus();
  await page.keyboard.press('Escape');
  await expect(page.getByText(/^已拒绝/)).toHaveCount(0);
  await expect(page).not.toHaveURL(/#\/tasks/);
  await page.goBack();
  const card = page.getByRole('region', { name: '详情' }).locator('[data-stub="ApprovalCard"]');
  await card.focus();
  await page.keyboard.press('Escape');
  await expect(page.getByText(/^已拒绝/)).toBeVisible();
  expect(errors).toEqual([]);
});
