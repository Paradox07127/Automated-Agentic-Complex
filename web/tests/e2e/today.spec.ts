import { expect, test } from '@playwright/test';
import { A1, T1 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

// 今天: what the removed 任务 and 观察 pages checked, on the page that took them over (old links, details, activity, sizes).

test('今天 lists 待处理 as rows, the dangerous one in red, and 去任务页处理 opens the tasks page', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  const need = page.locator('main section[aria-label="待处理"]');
  await expect(need.locator('[data-pending-row]')).toHaveCount(5);
  const row = need.locator(`[data-pending-row="${A1}"]`);
  await expect(row).toContainText('rm -rf build/');
  await expect(row).toContainText('危险');
  await expect(row).toHaveAttribute('data-tone', 'danger');
  // The brief decides nothing itself.
  await expect(need.getByRole('button', { name: /^批准/ })).toHaveCount(0);
  await need.getByRole('button', { name: '去任务页处理' }).click();
  await expect(page.locator('main[data-route-id="tasks"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test("an external session's 待处理 row opens it selected on the tasks page, where its card approves it", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await page.locator(`main section[aria-label="待处理"] [data-pending-row="${A1}"]`).click();
  await expect(page.locator('main[data-route-id="tasks"]')).toBeVisible();
  const row = page.locator(`[data-row="${A1}"]`);
  await expect(row).toHaveAttribute('aria-selected', 'true');
  const card = page.getByRole('region', { name: '详情' }).locator('[data-stub="ApprovalCard"]');
  await expect(card).toContainText('rm -rf build/');
  // A1 is dangerous: 批准 turns into 确认批准, and the second click decides.
  await card.getByRole('button', { name: /^批准/ }).click();
  await card.getByRole('button', { name: /^确认批准/ }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByText(/^已批准/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('the home disc has the 待处理 card; approving it moves the card on', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/home?plugins=all&still=1');
  const disc = page.locator('main [data-g="map"]');
  const card = disc.getByRole('group', { name: /rm -rf build\// });
  await expect(card).toContainText('rm -rf build/');
  await expect(disc.getByRole('button', { name: /待处理 5 项/ })).toBeVisible();
  // A1 is dangerous: 批准 turns into 确认批准, and the second click decides.
  await card.getByRole('button', { name: /^批准/ }).click();
  await card.getByRole('button', { name: /^确认批准/ }).click();
  await expect(card).toHaveCount(0);
  await expect(disc.getByRole('group', { name: /^审批：/ })).toBeVisible();
  await expect(disc.getByRole('button', { name: /待处理 4 项/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a held mouse press on the disc card’s 确认批准 still approves inside the tilted stage', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/home?plugins=all');
  const disc = page.locator('main [data-g="map"]');
  const card = disc.getByRole('group', { name: /rm -rf build\// });
  await card.getByRole('button', { name: /^批准/ }).click();
  const confirm = card.getByRole('button', { name: /^确认批准/ });
  await expect(confirm).toBeVisible();
  // Held long enough for the pressed sink to finish before the release.
  await confirm.click({ delay: 300 });
  await expect(card).toHaveCount(0);
  await expect(disc.getByRole('button', { name: /待处理 4 项/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a task selection on 今天 opens the tasks page in its place', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto(`main.html#/overview?sel=${encodeURIComponent(T1)}&demo=full&plugins=all&still=1`);
  await expect(page.locator('main[data-route-id="tasks"]')).toBeVisible();
  await expect(page).toHaveURL(/#\/tasks\?.*sel=job%3A/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('an episode link opens that episode on 今天, with 删除片段 and 排除 its app', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=screen_awareness,daily_brief&ep=1203&still=1');
  const sheet = page.getByRole('dialog', { name: '活动片段' });
  await expect(sheet).toContainText('排查 HostLink 断线');
  await expect(sheet.getByRole('button', { name: '删除片段' })).toBeVisible();
  await expect(sheet.getByRole('button', { name: /排除 Terminal/ })).toBeVisible();
  // The day timeline is on 每日简报 › 时间.
  await expect(page.locator('section[aria-label="今日时间线"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('每日简报 › 时间 has the day timeline under the hour chart, with no foreground and site count buttons', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=screen_awareness,daily_brief&tab=tm&still=1');
  const line = page.locator('section[aria-label="今日时间线"]');
  await expect(line).toBeVisible();
  const chart = (await page.locator('section[aria-label="在电脑前"]').boundingBox())!;
  expect((await line.boundingBox())!.y).toBeGreaterThanOrEqual(chart.y + chart.height);
  await expect(page.getByRole('button', { name: /^前台 / })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /在运行记录的今日时间线看/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

