import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

// Settings drawn after the game's settings panel: the outbound plate, the error demo and the kernel draft bar.

test('a reading in the outbound flow jumps to its setting row', async ({ page }) => {
  await page.goto('main.html#/settings?plugins=all&group=privacy&still=1');
  await page.getByRole('region', { name: '外发总览' }).getByRole('button', { name: /^截图（.*：送到模型服务，前往设置$/ }).click();
  await expect(page).toHaveURL(/item=shot/);
  await expect(page.locator('#set-shot')).toBeInViewport();
});

test('error demo: the config.json groups say the read failed and stay read-only, the others render', async ({ page }) => {
  await page.goto('main.html#/settings?plugins=all&state=error&group=privacy&still=1');
  // Shown once above the group; disabled switches keep it as their hidden description.
  await expect(page.getByText('读取设置失败，这一组暂不能修改').filter({ visible: true })).toHaveCount(1);
  // 系统权限's line may say a feature is 不可用：…; no row starts with the disabled prefix.
  await expect(page.getByText(/^不可用：/)).toHaveCount(0);
  await expect(page.getByRole('region', { name: '外发总览' })).toBeVisible();
  await page.goto('main.html#/settings?plugins=all&state=error&group=kernel&still=1');
  await expect(page.getByRole('region', { name: '当前内核' })).toBeVisible();
  await expect(page.getByText(/读取设置失败/)).toHaveCount(0);
});

test('kernel drafts show one bottom bar with the only primary button', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/settings?plugins=all&group=kernel&demo=draft&still=1');
  const bar = page.getByRole('region', { name: '未应用的改动' });
  await expect(bar).toBeInViewport();
  await expect(bar).toContainText('未应用 2 项');
  // 应用, in the shell's bottom bar, is the view's one primary button.
  await expect(page.locator('[data-stub="Btn"][data-variant="primary"]')).toHaveCount(1);
  await expect(bar.locator('[data-stub="Btn"][data-variant="primary"]')).toHaveText('应用');
  await bar.getByRole('button', { name: '撤销' }).click();
  await expect(bar).toHaveCount(0);
  expect(errors).toEqual([]);
});
