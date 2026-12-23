import { expect, test } from '@playwright/test';
import { A1, T2 } from '../../src/mock/fixtures/ids';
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

test('approval: no key approves a dangerous call, and ⏎ on another button of a card does not approve', async ({ page }) => {
  const open = async (sel: string) => {
    await page.goto(`main.html#/tasks?plugins=all&sel=${encodeURIComponent(sel)}&still=1`);
    return page.getByRole('region', { name: '详情' }).locator('[data-stub="ApprovalCard"]');
  };
  const danger = await open(A1);
  const approve = danger.locator('[data-approve] button');
  for (const [at, key] of [[danger, 'Enter'], [approve, 'Enter'], [approve, 'Space']] as const) {
    await at.focus();
    await page.keyboard.press(key);
    await expect(danger.getByText(/鼠标点/).last()).toBeVisible();
    // Read at once: a first press disarms by itself after CONFIRM_MS.
    expect(await approve.textContent()).toBe('批准');
  }
  const card = await open(T2);
  await card.getByRole('button', { name: /^详情/ }).focus();
  await page.keyboard.press('Enter');
  await expect(card.getByRole('button', { name: /^批准/ })).toBeVisible();
  await expect(page.getByText(/^已批准/)).toHaveCount(0);
});
