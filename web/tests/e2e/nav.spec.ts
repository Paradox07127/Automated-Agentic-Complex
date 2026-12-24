import { expect, test } from '@playwright/test';
import { T4 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

test('overview: a finished role task in the day\'s record opens that task on the tasks page and lands on its row', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await page.getByRole('button', { name: /^完成任务：生成 Metal 渲染基准报告/ }).click();
  await expect(page.locator('[data-nav-hl]')).toHaveAttribute('data-nav-target', `task-${T4}`);
  await expect(page.getByRole('region', { name: '详情' }).getByRole('heading', { name: '生成 Metal 渲染基准报告' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('the back key and Esc go up one level: a 角色 panel to 总览, 总览 to 主页', async ({ page }) => {
  const errors = collectErrors(page);
  const nav = page.getByRole('navigation', { name: '主导航' });
  await page.goto('main.html#/character?pane=voice&plugins=all&still=1');
  await expect(page.locator('main[data-route-id="character"]')).toBeVisible();
  await nav.getByRole('button', { name: '返回总览' }).click();
  await expect(page).toHaveURL(/#\/character\?/);
  await expect(page).not.toHaveURL(/pane=/);
  await nav.getByRole('button', { name: '回主页' }).click();
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
  await page.goto('main.html#/character?pane=motion&plugins=all&still=1');
  await expect(nav.getByRole('button', { name: '返回总览' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page).not.toHaveURL(/pane=/);
  await expect(page.locator('main[data-route-id="character"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
  expect(errors).toEqual([]);
});
