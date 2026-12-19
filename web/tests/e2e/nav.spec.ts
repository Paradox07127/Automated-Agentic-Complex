import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

// Cross-page jumps through shell/nav.ts: each chain checks the landing hash and that the landing element
// carries the highlight (`data-nav-hl`). `still=1` keeps the highlight and is carried across the jump.

async function expectLanding(page: Page, hash: RegExp, target: string | RegExp) {
  await expect(page).toHaveURL(hash);
  const hl = page.locator('[data-nav-hl]');
  await expect(hl).toBeVisible();
  await expect(hl).toHaveAttribute('data-nav-target', target);
  await expect(page).toHaveURL(/still=1/);
}

test('overview: a finished role task in the day\'s record opens that task on the tasks page and lands on its row', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await page.getByRole('button', { name: /^完成任务：生成 Metal 渲染基准报告/ }).click();
  await expectLanding(page, /#\/tasks\?.*sel=(job|task)%3A[\w-]+/, /^task-(job|task):/);
  await expect(page.getByRole('region', { name: '详情' }).getByRole('heading', { name: '生成 Metal 渲染基准报告' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('diag voice row ↗ lands on the voice source row in its card on 功能', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/diag?plugins=all&still=1');
  await page.locator('[data-row="voice"]').getByRole('button', { name: '功能 › 语音' }).click();
  await expectLanding(page, /#\/features\?.*item=tts/, 'set-tts');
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

test('⌘K jumps to a page', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/overview?plugins=all&still=1');
  await expect(page.locator('main[data-route-id="overview"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type('诊断');
  await page.keyboard.press('Enter');
  // A plain page jump names no landing, so nothing is framed.
  await expect(page.locator('main[data-route-id="diag"]')).toBeVisible();
  await expect(page).not.toHaveURL(/focus=/);
  await expect(page.locator('[data-nav-hl]')).toHaveCount(0);
  await expect(page).toHaveURL(/still=1/);
  expect(errors).toEqual([]);
});

