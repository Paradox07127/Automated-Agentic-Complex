import { expect, test, type Locator, type Page } from '@playwright/test';
import { A2 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

// 每日简报 as a statistics page: the 日 / 7 天 / 30 天 switch and the day pager, one screen at 1280×800, the blocks and
// event rows that open what they count, the loading demo, no 免打扰 menu and expiring approvals.

const blocks = (page: Page) => page.locator('main [data-kpi]');
const range = (page: Page, name: string) => page.getByRole('radiogroup', { name: '统计范围' }).getByRole('radio', { name, exact: true });
const events = (page: Page) => page.getByRole('region', { name: '这一天发生的事' });

async function inFirstScreen(el: Locator) {
  await expect(el).toBeVisible();
  const box = await el.boundingBox();
  expect(box, 'has a box').not.toBeNull();
  expect(box!.y + box!.height).toBeLessThanOrEqual(800);
}

/** The shell's content scroller: its scrollHeight and clientHeight. */
const scroll = (page: Page) =>
  page.locator('[data-shell="content"]').evaluate((e) => ({ sh: e.scrollHeight, ch: e.clientHeight }));

test('日 / 7 天 / 30 天 switch the view and stay in the address across a reload; the pager steps a day', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await expect(page.getByRole('table', { name: '每小时在电脑前（分钟）' })).toBeAttached();
  for (const [name, id] of [['7 天', '7'], ['30 天', '30']] as const) {
    await range(page, name).click();
    await expect(range(page, name)).toHaveAttribute('aria-checked', 'true');
    await expect(page).toHaveURL(new RegExp(`range=(%22)?${id}(%22)?(&|$)`));
    await expect(page.getByRole('table', { name: /^对话日历/ })).toBeAttached();
    await expect(page.locator('[data-cal-day]')).toHaveCount(Number(id));
  }
  await page.reload();
  await expect(range(page, '30 天')).toHaveAttribute('aria-checked', 'true');
  await range(page, '日').click();
  await expect(events(page)).toBeVisible();
  const day = await page.locator('[data-date]').getAttribute('data-date');
  await page.getByRole('button', { name: '前一日' }).click();
  await expect(page.locator('[data-date]')).not.toHaveAttribute('data-date', day!);
  await expect(page).toHaveURL(/date=\d{4}-\d{2}-\d{2}/);
  expect(errors).toEqual([]);
});

test('a cell of the 30-day talk calendar opens that day', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1&range=30');
  const cell = page.locator('[data-cal-day]').nth(3);
  const date = await cell.getAttribute('data-cal-day');
  await expect(cell).toHaveAttribute('title', /^对话 \d+ 次/);
  await cell.click();
  await expect(range(page, '日')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('[data-date]')).toHaveAttribute('data-date', date!);
  await expect(page.getByRole('table', { name: /^热点图/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('loading: a skeleton, one 读取中 in the command bar, no numbers', async ({ page }) => {
  await page.goto('main.html#/overview?plugins=all&still=1&state=loading');
  await expect(page.locator('main [aria-busy="true"]').first()).toBeVisible();
  await expect(blocks(page)).toHaveCount(0);
  await expect(page.locator('main [data-shell="content"]')).not.toContainText('正在读取');
  await expect(page.getByRole('navigation', { name: '主导航' })).toContainText('读取中');
});

test('每日简报 fits 1280×800 in every range without scrolling, the first 待处理 row on screen', async ({ page }) => {
  const errors = collectErrors(page);
  for (const r of ['', '&range=7', '&range=30']) {
    await page.goto(`main.html#/overview?plugins=all&still=1${r}`);
    await expect(blocks(page).first()).toBeVisible();
    const { sh, ch } = await scroll(page);
    expect(sh, `range${r}`).toBeLessThanOrEqual(ch);
  }
  await page.goto('main.html#/overview?plugins=all&still=1');
  await inFirstScreen(events(page).locator('[data-pending-row]').first());
  expect(errors).toEqual([]);
});

test('the 异常 block opens the day’s error list, and the header has no 免打扰 menu', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await page.getByRole('button', { name: /^异常 \d+，查看异常列表/ }).click();
  await expect(page.getByRole('dialog', { name: '异常记录' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '免打扰' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('with screen observation off (agentd’s switch) the hour chart and apps say why and lead to the switch', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&sw=agent,code,voice&still=1');
  const hour = page.getByRole('region', { name: '每小时' });
  await expect(hour).toContainText('屏幕感知关着');
  await expect(page.getByRole('table', { name: '每小时在电脑前（分钟）' })).toHaveCount(0);
  await hour.getByRole('button', { name: '开启屏幕感知' }).click();
  await expect(page.locator('main[data-route-id="features"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test('expired approvals leave 这一天发生的事', async ({ page }) => {
  const errors = collectErrors(page);
  await page.clock.install();
  await page.goto('main.html#/overview?plugins=all');
  const rows = events(page).locator('[data-pending-row]');
  await expect(rows).toHaveCount(5);
  await page.clock.fastForward(30_000);
  await expect(events(page).locator(`[data-pending-row="${A2}"]`)).toHaveCount(0);
  expect(await rows.count()).toBeLessThan(5);
  await page.clock.fastForward(32_000);
  await expect(rows).toHaveCount(2);
  expect(errors).toEqual([]);
});
