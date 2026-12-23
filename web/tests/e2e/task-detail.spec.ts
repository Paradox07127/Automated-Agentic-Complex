import { expect, test } from '@playwright/test';
import { A1, T2 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

/** ApprovalCard's DOUBLE_CLICK_MS; that module pulls in CSS, which this runner does not load. */
const DOUBLE_CLICK_MS = 400;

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

test('approval: ⏎ on another button of a card does not approve; a held ⏎ does not approve a dangerous call, a second press does', async ({ page }) => {
  const open = async (sel: string) => {
    await page.goto(`main.html#/tasks?plugins=all&sel=${encodeURIComponent(sel)}&still=1`);
    return page.getByRole('region', { name: '详情' }).locator('[data-stub="ApprovalCard"]');
  };
  const card = await open(T2);
  await card.getByRole('button', { name: /^详情/ }).focus();
  await page.keyboard.press('Enter');
  await expect(card.getByRole('button', { name: /^批准/ })).toBeVisible();
  await expect(page.getByText(/^已批准/)).toHaveCount(0);
  const approve = (await open(A1)).locator('[data-approve] button');
  await approve.focus();
  await page.keyboard.down('Enter');
  await page.waitForTimeout(DOUBLE_CLICK_MS);
  await page.keyboard.down('Enter');
  await expect(approve).toContainText('确认批准');
  await expect(page.getByText(/^已批准/)).toHaveCount(0);
  await page.keyboard.up('Enter');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/^已批准/)).toBeVisible();
});
