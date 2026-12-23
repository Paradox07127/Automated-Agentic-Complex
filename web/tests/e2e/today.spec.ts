import { expect, test } from '@playwright/test';
import { A1 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

/** ApprovalCard's DOUBLE_CLICK_MS; that module pulls in CSS, which this runner does not load. */
const DOUBLE_CLICK_MS = 400;

test("an external session's 待处理 row opens it selected on the tasks page, where its card approves it", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await page.locator(`main section[aria-label="这一天发生的事"] [data-pending-row="${A1}"]`).click();
  await expect(page.locator('main[data-route-id="tasks"]')).toBeVisible();
  const row = page.locator(`[data-row="${A1}"]`);
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  const card = page.getByRole('region', { name: '详情' }).locator('[data-stub="ApprovalCard"]');
  await expect(card).toContainText('rm -rf build/');
  // A1 is dangerous: 批准 turns into 确认批准, and the second click, past a double click's, decides.
  await card.getByRole('button', { name: /^批准/ }).click();
  await page.waitForTimeout(DOUBLE_CLICK_MS);
  await card.getByRole('button', { name: /^确认批准/ }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByText(/^已批准/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('a held mouse press on the disc card’s 确认批准 still approves inside the tilted stage', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/home?plugins=all');
  const disc = page.locator('main [data-g="map"]');
  const card = disc.getByRole('group', { name: /rm -rf build\// });
  await expect(card.getByText('命中危险规则：会递归删除文件夹')).toBeVisible();
  await card.getByRole('button', { name: /^批准/ }).click();
  const confirm = card.getByRole('button', { name: /^确认批准/ });
  await expect(confirm).toBeVisible();
  await page.waitForTimeout(DOUBLE_CLICK_MS);
  // Held long enough for the pressed sink to finish before the release.
  await confirm.click({ delay: 300 });
  await expect(card).toHaveCount(0);
  expect(errors).toEqual([]);
});
