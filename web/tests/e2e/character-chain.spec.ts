import { expect, test, type Page } from '@playwright/test';

async function open(page: Page, width: number, height: number, query = '') {
  await page.setViewportSize({ width, height });
  await page.goto(`main.html#/character?still=1&pane=chain${query}`);
  const graph = page.getByRole('group', { name: '动作图' });
  await expect(graph).toBeVisible();
  return graph;
}

test('motion editing controls fit in a narrow window', async ({ page }) => {
  const graph = await open(page, 900, 600, '&board=1');
  await graph.getByText('循环', { exact: true }).click();
  for (const el of [
    page.getByRole('button', { name: '保存' }),
    page.getByRole('button', { name: '单独预览' }),
    page.getByRole('button', { name: '从图里拿掉' }),
    page.getByRole('group', { name: '缩放' }),
    page.getByRole('complementary', { name: '检视' }),
    page.getByRole('complementary', { name: '片段库' }),
  ]) {
    await expect(el).toBeInViewport({ ratio: 1 });
  }
});

test('a stand-up clip dragged from the library onto the missing transition fills it', async ({ page }) => {
  const graph = await open(page, 1280, 800);
  // 检查 lists it and takes the canvas there.
  await page.getByRole('button', { name: '检查' }).click();
  await page.locator('[data-problem="gap"]').click();
  const gap = graph.locator('[data-shape="gap"]');
  await expect(gap).toHaveAttribute('aria-pressed', 'true');
  await expect(gap).toHaveCount(1);
  // A clip group lists three until a search narrows it.
  await page.getByRole('textbox', { name: '搜索片段或触发' }).fill('stand_up');
  await page.locator('[data-lib-item="stand_up_a"]').dragTo(gap);
  await expect(gap).toHaveCount(0);
  await page.getByRole('button', { name: '撤销' }).click();
  await expect(gap).toHaveCount(1);
  await page.getByRole('button', { name: '重做' }).click();
  await expect(gap).toHaveCount(0);
});
