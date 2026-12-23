import { expect, test, type Page } from '@playwright/test';
import { A2 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

const range = (page: Page, name: string) => page.getByRole('radiogroup', { name: '统计范围' }).getByRole('radio', { name, exact: true });
const events = (page: Page) => page.getByRole('region', { name: '这一天发生的事' });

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

test('while the service is away 这一天发生的事 keeps its height, so its place in the list stays', async ({ page }) => {
  await page.goto('main.html#/overview?plugins=all&still=1&demo=disconnected');
  await expect(page.locator('[data-stub="PowerState"]')).toBeVisible();
  await events(page).hover();
  await page.mouse.wheel(0, 40);
  await expect.poll(() => events(page).evaluate((el) => Math.max(...[...el.querySelectorAll('div')].map((d) => d.scrollTop)))).toBe(40);
});

test('expired approvals leave 这一天发生的事', async ({ page }) => {
  const errors = collectErrors(page);
  await page.clock.install();
  await page.goto('main.html#/overview?plugins=all');
  const rows = events(page).locator('[data-pending-row]');
  const approval = rows.and(page.locator(`[data-pending-row="${A2}"]`));
  await expect(approval).toBeVisible();
  await page.clock.fastForward(30_000);
  await expect(approval).toHaveCount(0);
  expect(errors).toEqual([]);
});
