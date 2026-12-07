import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

// Character page: blocks, interactions, loading and error demos, and the layout of a narrow window.

// The section jump row scrolls sideways on purpose (`data-hscroll`).
const overflowX = (page: Page, id: string) =>
  page.evaluate((id) =>
    [document.documentElement, document.querySelector('[data-shell="content"]'), ...document.querySelectorAll(`[data-page="${id}"] *`)].some(
      (e) => e != null && !e.hasAttribute('data-hscroll') && getComputedStyle(e).overflowX !== 'visible' && getComputedStyle(e).overflowX !== 'hidden' && getComputedStyle(e).overflowX !== 'clip' && e.scrollWidth > e.clientWidth + 1,
    ),
  id);

/** 角色管理 opens from 管理 in the 全部角色 pop over its key bottom left on 总览, as its own pane. */
async function manage(page: Page) {
  await page.getByRole('button', { name: '全部角色' }).click();
  await page.getByRole('dialog', { name: '全部角色' }).getByRole('button', { name: '管理' }).click();
  const list = page.getByRole('region', { name: '角色管理' });
  await expect(list).toBeVisible();
  await expect(page).toHaveURL(/pane=manage/);
  return list;
}

test('ok: roster, stage and the motion table with two unsaved switches; no state tabs', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/character?still=1&demo=ok');
  await expect(page.getByRole('region', { name: '角色管理' })).toHaveCount(0);
  await manage(page);
  await page.goto('main.html#/character?still=1&demo=ok&pane=motion');
  // The heads row stays on the detail panes; 「全部角色」 is 总览's.
  await expect(page.getByRole('group', { name: '角色头像' })).toBeVisible();
  await expect(page.getByRole('button', { name: '全部角色' })).toHaveCount(0);
  // The selected motion is its row; the stage has no 当前动作 band.
  await expect(page.locator('[data-motion="nod"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('grid', { name: '全部动作' })).toContainText('移动与姿态');
  await expect(page.getByRole('region', { name: '状态与行为决策' })).toHaveCount(0);
  await expect(page.getByText(/已修改\s*2\s*项/)).toBeVisible();
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('loading: the header and an empty stage show before the catalog', async ({ page }) => {
  await page.goto('main.html#/character?still=1&state=loading');
  await expect(page.getByRole('status').getByRole('progressbar', { name: '读取中' })).toBeVisible();
  await expect(page.locator('[data-stage][aria-busy="true"]')).toBeVisible();
});

test('900×600: the portrait stays beside the action list', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto('main.html#/character?still=1&pane=motion');
  const preview = page.locator('[data-preview-stage]');
  await expect(preview).toBeVisible();
  const stage = (await preview.boundingBox())!;
  const grid = page.getByRole('grid', { name: '全部动作' });
  await expect(grid).toBeVisible();
  const table = (await grid.boundingBox())!;
  expect(table.x).toBeGreaterThan(stage.x + stage.width);
  expect(table.width).toBeGreaterThan(stage.width);
  expect(await overflowX(page, 'character')).toBe(false);
});

test('interactions: pick a motion, preview on the desktop', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/character?still=1&pane=motion');
  const stage = page.locator('[data-stage]');
  await page.locator('[data-motion="wave"]').getByRole('button', { pressed: false }).click();
  await expect(page.locator('[data-motion="wave"]')).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: /桌面预览/ }).click();
  await expect(stage.getByRole('status')).toContainText('挥手');
  expect(errors).toEqual([]);
});

test('error: says the state read failed and keeps the page', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/character?still=1&state=error&pane=motion');
  await expect(page.getByText(/读取角色状态失败/)).toBeVisible();
  await expect(page.getByRole('grid', { name: '全部动作' })).toBeVisible();
  expect(errors).toEqual([]);
});

// The 服装 and 显示 tabs head their rows; 设置 › 画面's 大小 heading heads one row that holds the slider and its readout on one line.
test('900: 服装, 显示 and 大小 head their rows, and the 大小 row keeps slider and readout on one line', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto('main.html#/settings?still=1&group=render');
  const size = page.getByRole('region', { name: '大小' });
  const title = (await size.getByRole('heading', { name: '大小', exact: true }).boundingBox())!;
  const row = (await size.locator('[data-size-row]').boundingBox())!;
  const slider = (await size.getByRole('slider', { name: '大小' }).boundingBox())!;
  const out = (await size.locator('[data-size-row]').getByRole('button', { name: /^大小：/ }).boundingBox())!;
  expect(row.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
  for (const box of [slider, out]) {
    expect(box.y).toBeGreaterThanOrEqual(row.y - 1);
    expect(box.y + box.height).toBeLessThanOrEqual(row.y + row.height + 1);
  }
  expect(out.x).toBeGreaterThan(slider.x + slider.width - 1);
  expect(out.x + out.width).toBeLessThanOrEqual(row.x + row.width + 1);
  await page.goto('main.html#/character?still=1&pane=look');
  const tabs = page.getByRole('tablist', { name: '角色页签' });
  const pane = page.locator('[data-view="operator"] [data-pane="look"]');
  const heads = async (tab: string, list: ReturnType<Page['locator']>) => {
    const t = (await tabs.getByRole('tab', { name: tab }).boundingBox())!;
    const c = (await list.boundingBox())!;
    expect(c.y, tab).toBeGreaterThanOrEqual(t.y + t.height - 1);
  };
  await heads('服装', pane.getByRole('group', { name: '外观' }));
  await expect(pane.getByRole('slider', { name: '大小' })).toHaveCount(0);
  // 显示 has its own tab in the detail panel.
  await tabs.getByRole('tab', { name: '显示' }).click();
  await heads('显示', pane.getByRole('group', { name: '服装分层' }));
});

