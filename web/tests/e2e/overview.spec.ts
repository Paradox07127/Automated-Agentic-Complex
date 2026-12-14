import { expect, test, type Locator, type Page } from '@playwright/test';
import { A1, A2, Q1 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

// 每日简报 on 总览: the four tabs, the readout band, the loading demo, the first screen at 1280×800, no 免打扰 menu and expiring approvals.

const band = (page: Page) => page.getByRole('list', { name: '读数' }).locator('[data-item]');
const tab = (page: Page, name: string) => page.getByRole('tablist', { name: '简报页签' }).getByRole('tab', { name });

async function inFirstScreen(el: Locator) {
  await expect(el).toBeVisible();
  const box = await el.boundingBox();
  expect(box, 'has a box').not.toBeNull();
  expect(box!.y + box!.height).toBeLessThanOrEqual(800);
}

test('the four tabs switch the view and stay in the address across a reload', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  for (const [name, id] of [['当日动态', 'char'], ['时间', 'tm'], ['明细', 'dt']] as const) {
    await tab(page, name).click();
    await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(new RegExp(`tab=${id}`));
    await expect(band(page)).toHaveCount(0);
  }
  await page.reload();
  await expect(tab(page, '明细')).toHaveAttribute('aria-selected', 'true');
  await tab(page, '总览').click();
  await expect(band(page).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('loading: a skeleton, one 读取中 in the command bar, no numbers', async ({ page }) => {
  await page.goto('main.html#/overview?plugins=all&still=1&state=loading');
  await expect(page.locator('main [aria-busy="true"]').first()).toBeVisible();
  await expect(band(page)).toHaveCount(0);
  await expect(page.locator('main [data-shell="content"]')).not.toContainText('正在读取');
  await expect(page.getByRole('navigation', { name: '主导航' })).toContainText('读取中');
});

test('overview-default (每日简报): the first 待处理 row and the running rows are on the first screen', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await inFirstScreen(page.locator('section[aria-label="待处理"] [data-pending-row]').first());
  const running = page.locator('section[aria-label="进行中"] [data-run]');
  expect(await running.count()).toBeGreaterThan(0);
  for (const el of await running.all()) await inFirstScreen(el);
  expect(errors).toEqual([]);
});

test('overview: the header has no 免打扰 menu, which is on her wheel', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await expect(page.getByRole('region', { name: '今日摘要' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '免打扰' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('overview: expired approvals leave the 待处理 count and the first row moves to the next open item', async ({ page }) => {
  const errors = collectErrors(page);
  await page.clock.install();
  await page.goto('main.html#/overview?plugins=all');
  const sec = page.locator('section[aria-label="待处理"]');
  const count = sec.locator('header > .num');
  const rows = sec.locator('[data-pending-row]');
  await expect(count).toHaveText('5');
  await expect(rows.first()).toHaveAttribute('data-pending-row', A1);
  await page.clock.fastForward(30_000);
  await expect(count).toHaveText('4');
  await expect(rows).toHaveCount(4);
  await expect(sec.locator(`[data-pending-row="${A2}"]`)).toHaveCount(0);
  await page.clock.fastForward(32_000);
  await expect(count).toHaveText('2');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAttribute('data-pending-row', Q1);
  expect(errors).toEqual([]);
});
