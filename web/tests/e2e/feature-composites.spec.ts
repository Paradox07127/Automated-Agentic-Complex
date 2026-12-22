import { expect, test, type Page } from '@playwright/test';

const demo = (c: string, d: string, extra = '') => `tests/fixtures/catalog/index.html#?c=${c}&d=${d}&still=1${extra}`;

async function open(page: Page, c: string, d: string, extra = '') {
  await page.goto(demo(c, d, extra));
  await expect(page.locator(`[data-stub="${c}"]`).first()).toBeVisible();
}

test('dangerous approval ignores Enter and Space and stays inside the card', async ({ page }) => {
  await open(page, 'ApprovalCard', 'danger');
  const card = page.locator('[data-stub="ApprovalCard"]');
  const approve = card.locator('[data-approve] button');
  await expect(approve).toHaveText('批准');
  for (const key of ['Enter', 'Space']) {
    await approve.focus();
    await page.keyboard.press(key);
    await expect(card.getByRole('status')).toContainText('仅限鼠标点击');
    await expect(card).not.toHaveAttribute('data-outcome');
  }
  const [c, b] = await Promise.all([card.boundingBox(), approve.boundingBox()]);
  expect(b && c && b.y + b.height <= c.y + c.height && b.x + b.width <= c.x + c.width).toBe(true);
});
