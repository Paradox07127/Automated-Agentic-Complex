import { expect, test, type Locator, type Page } from '@playwright/test';

// Trace components, DecisionBar, and the approval / delivery composites in the component catalog.

const demo = (c: string, d: string, extra = '') => `tests/fixtures/catalog/index.html#?c=${c}&d=${d}&still=1${extra}`;

async function open(page: Page, c: string, d: string, extra = '') {
  await page.goto(demo(c, d, extra));
  await expect(page.locator(`[data-stub="${c}"]`).first()).toBeVisible();
}

async function sameRow(a: Locator, b: Locator) {
  const [ra, rb] = await Promise.all([a.boundingBox(), b.boundingBox()]);
  expect(ra && rb).toBeTruthy();
  if (!ra || !rb) return;
  // Vertical spans overlap, and b starts to the right of a.
  expect(ra.y < rb.y + rb.height && rb.y < ra.y + ra.height).toBe(true);
  expect(rb.x).toBeGreaterThanOrEqual(ra.x + ra.width - 1);
}

test('dangerous approve ignores Enter and Space; the button sits inside the card', async ({ page }) => {
  await open(page, 'ApprovalCard', 'danger');
  const card = page.locator('[data-stub="ApprovalCard"]');
  const approve = card.locator('[data-approve] button');
  await expect(approve).toHaveText('批准');
  for (const key of ['Enter', 'Space']) {
    await approve.focus();
    await page.keyboard.press(key);
    await expect(card.getByRole('alert')).toContainText('只能用鼠标点');
    await expect(card).not.toHaveAttribute('data-outcome');
  }
  const [c, b] = await Promise.all([card.boundingBox(), approve.boundingBox()]);
  expect(b && c && b.y + b.height <= c.y + c.height && b.x + b.width <= c.x + c.width).toBe(true);
});

test('DeliveryChain puts the chain and the verification on one row', async ({ page }) => {
  await open(page, 'DeliveryChain', 'waiting');
  const root = page.locator('[data-stub="DeliveryChain"]');
  const [chain, verify] = await Promise.all([root.locator('[data-stub="NodeChain"]').boundingBox(), root.getByText(/已自动检查|未验证/).boundingBox()]);
  expect(chain && verify && verify.y < chain.y + chain.height && verify.x >= chain.x + chain.width - 1).toBe(true);
});

test('the drawer version row puts both chains on one row', async ({ page }) => {
  await open(page, 'TaskDrawer', 'review');
  const drawer = page.locator('[data-stub="TaskDrawer"]');
  await sameRow(drawer.locator('[data-stub="VersionChain"]'), drawer.locator('[data-stub="NodeChain"]'));
  await expect(drawer.locator('[data-stub="DecisionBar"][data-kind="review"]')).toBeVisible();
});
