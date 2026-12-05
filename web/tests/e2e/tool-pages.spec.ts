import { expect, test } from '@playwright/test';

test('onboarding: the step card sits beside the media frame, no paging arrows', async ({ page }) => {
  await page.goto('main.html#/onboarding?demo=chat&still=1');
  const guide = page.locator('[data-page="onboarding"]');
  await expect(page.getByRole('tab', { name: '02 对话' })).toHaveAttribute('aria-selected', 'true');
  const card = await guide.getByRole('heading', { level: 1 }).boundingBox();
  const frame = await guide.locator('[data-stub="GameFrame"]').boundingBox();
  expect(card!.x + card!.width).toBeLessThan(frame!.x);
  await expect(guide.getByRole('button', { name: /上一页|下一页/, includeHidden: true })).toHaveCount(0);
});
