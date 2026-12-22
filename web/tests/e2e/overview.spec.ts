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

test('with screen observation off (agentd’s switch) the hour chart shows her hours, and apps say why and lead to the switch', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&sw=agent,code,voice&still=1');
  const hour = page.getByRole('region', { name: '每小时' });
  await expect(hour.getByRole('table', { name: '她每小时在桌面（分钟）' })).toHaveCount(1);
  await expect(page.getByRole('table', { name: '每小时在电脑前（分钟）' })).toHaveCount(0);
  await page.getByRole('radio', { name: '应用' }).click();
  await page.getByRole('button', { name: '开启屏幕感知' }).click();
  await expect(page.locator('main[data-route-id="features"]')).toBeVisible();
  expect(errors).toEqual([]);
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
