import { expect, test, type Page } from '@playwright/test';

// First-run guide on main.html#/onboarding (fake bridge, onboarding surface): the step cells, the settings rows, the action bar.

async function open(page: Page, query = '') {
  await page.goto('about:blank');
  await page.goto(`main.html#/onboarding${query ? `?${query}` : ''}`);
  const guide = page.locator('[data-page="onboarding"]');
  await expect(guide).toBeVisible();
  return guide;
}

test('跳过引导 asks on white paper; Esc keeps the guide', async ({ page }) => {
  const guide = await open(page);
  const bar = guide.getByRole('group', { name: '首次设置操作' });
  await bar.getByRole('button', { name: '跳过引导' }).click();
  const paper = page.getByRole('dialog', { name: '跳过首次设置？' });
  await expect(paper).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(paper).toHaveCount(0);
  await bar.getByRole('button', { name: '跳过引导' }).click();
  await page.getByRole('dialog', { name: '跳过首次设置？' }).getByRole('button', { name: '跳过' }).click();
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
});

test('1024: a long package name in the import progress ends in an ellipsis and the block stays inside the guide', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  const guide = await open(page);
  await guide.getByRole('button', { name: '导入角色包' }).click();
  // The fake check finds five packages; the new one with the long name installs first.
  await page.getByRole('dialog').getByRole('button', { name: '导入 2 个' }).click();
  const run = guide.getByRole('status', { name: '导入进度' });
  await expect(run).toBeVisible();
  const fit = await run.evaluate((e) => {
    const name = e.querySelector('b')!;
    return { right: e.getBoundingClientRect().right, edge: e.closest('[data-page="onboarding"]')!.getBoundingClientRect().right, cut: name.scrollWidth > name.clientWidth };
  });
  expect(fit.cut).toBe(true);
  expect(fit.right).toBeLessThanOrEqual(fit.edge);
});

test('Q and E step through the cells', async ({ page }) => {
  const guide = await open(page, 'demo=chat-ok');
  await expect(guide).toHaveAttribute('data-step', '2');
  await page.keyboard.press('q');
  await expect(guide).toHaveAttribute('data-step', '1');
  await page.keyboard.press('e');
  await expect(guide).toHaveAttribute('data-step', '2');
});

test('onboarding: the step card sits beside the media frame, no paging arrows', async ({ page }) => {
  await page.goto('main.html#/onboarding?demo=chat&still=1');
  const guide = page.locator('[data-page="onboarding"]');
  await expect(page.getByRole('tab', { name: '02 对话' })).toHaveAttribute('aria-selected', 'true');
  const card = await guide.getByRole('heading', { level: 1 }).boundingBox();
  const frame = await guide.locator('[data-stub="GameFrame"]').boundingBox();
  expect(card!.x + card!.width).toBeLessThan(frame!.x);
  await expect(guide.getByRole('button', { name: /上一页|下一页/, includeHidden: true })).toHaveCount(0);
});
