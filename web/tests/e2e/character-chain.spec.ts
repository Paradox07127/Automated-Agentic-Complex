import { expect, test } from '@playwright/test';

test('a stand-up clip dragged from the library onto the missing transition fills it', async ({ page }) => {
  await page.goto('main.html#/character?still=1&pane=chain');
  await page.getByRole('radio', { name: '接线图' }).click();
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

test('at the smallest window no two seconds of the ruler touch and the legend leaves the canvas free', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto('main.html#/character?still=1&pane=chain');
  await page.getByRole('radio', { name: '接线图' }).click();
  const graph = page.getByRole('group', { name: '动作图' });
  await graph.locator('[data-node^="seg/"]').first().click();
  const marks = page.locator('[data-timeline] b', { hasText: /^\d+( 秒)?$/ });
  await expect(marks.last()).toBeVisible();
  const boxes = await marks.evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => [r.left, r.right] as const));
  for (const [i, [left]] of boxes.slice(1).entries()) expect(left).toBeGreaterThan(boxes[i]![1]);
  await expect(graph.locator('[data-legend]')).toBeHidden();
  await page.setViewportSize({ width: 884, height: 561 });
  await graph.getByRole('button', { name: '图例' }).click();
  const legend = page.getByRole('group', { name: '图例' });
  for (const entry of await legend.locator('> span').all()) await expect(entry).toBeInViewport({ ratio: 1 });
});
