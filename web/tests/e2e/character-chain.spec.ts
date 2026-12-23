import { expect, test } from '@playwright/test';

test('a stand-up clip dragged from the library onto the missing transition fills it', async ({ page }) => {
  await page.goto('main.html#/character?still=1&pane=chain');
  const graph = page.getByRole('group', { name: '动作图' });
  await page.getByRole('button', { name: '检查' }).click();
  await page.locator('[data-problem="gap"]').click();
  const gap = graph.locator('[data-shape="gap"]');
  await expect(gap).toHaveAttribute('aria-pressed', 'true');
  await expect(gap).toHaveCount(1);
  await page.getByRole('textbox', { name: '搜索片段或触发' }).fill('stand_up');
  await page.locator('[data-lib-item="stand_up_a"]').dragTo(gap);
  await expect(gap).toHaveCount(0);
  await page.getByRole('button', { name: '撤销' }).click();
  await expect(gap).toHaveCount(1);
  await page.getByRole('button', { name: '重做' }).click();
  await expect(gap).toHaveCount(0);
});
