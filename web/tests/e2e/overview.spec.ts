import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

// 每日简报 on 总览: the four tabs, the readout band and the loading demo.

const band = (page: Page) => page.getByRole('list', { name: '读数' }).locator('[data-item]');
const tab = (page: Page, name: string) => page.getByRole('tablist', { name: '简报页签' }).getByRole('tab', { name });

test('the four tabs switch the view and stay in the address across a reload', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  for (const [name, id] of [['角色', 'char'], ['时间', 'tm'], ['明细', 'dt']] as const) {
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

