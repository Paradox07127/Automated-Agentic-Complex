import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

// Shell shortcuts and one title in the chat task sheet.

// The shell layout owns ⌘N, in 开发者模式 only (on by default in e2e builds), so one page stands for all.
test('⌘N on settings opens the 派发任务 editor on the tasks page', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/settings?plugins=all&still=1');
  await expect(page.locator('main[data-route-id="settings"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+n');
  await expect(page).toHaveURL(/#\/tasks\?/);
  await expect(page.getByRole('form', { name: '派发任务' })).toBeVisible();
  expect(errors).toEqual([]);
});

// At this width the chat task Sheet is docked as a column, not a modal, so ⌘N still goes to 派发任务.
test('⌘N works beside the chat task column', async ({ page }) => {
  await page.goto('main.html#/chat?plugins=all&demo=plan-snapshot&still=1');
  await expect(page.getByRole('complementary', { name: '任务', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+n');
  await expect(page).toHaveURL(/#\/tasks\?/);
});

test('⌘K lists 快速输入 and 免打扰 under 动作', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/memory?plugins=all&still=1&demo=palette');
  const list = page.getByRole('listbox');
  const actions = list.locator('[data-group="动作"] ~ [role="option"]');
  await expect(actions.filter({ hasText: '快速输入' })).toHaveCount(1);
  await expect(actions.filter({ hasText: '免打扰' })).toHaveCount(1);
  await page.getByRole('combobox', { name: '命令' }).fill('免打扰');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/已进入免打扰/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('chat task column: one task title, one set of task actions and a tool section', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/chat?plugins=all&demo=plan-snapshot&still=1');
  const sheet = page.getByRole('complementary', { name: '任务', exact: true });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('heading', { name: '整理本周提交周报' })).toHaveCount(1);
  await expect(sheet.getByRole('region', { name: '工具调用' })).toBeVisible();
  await expect(sheet.getByText(/在任务中打开/)).toHaveCount(1);
  await expect(sheet.getByText(/打开过/)).toHaveCount(1);
  // /agent/runs carries no plan, so the demo run shows the「还没有计划」note until plan events fill it.
  await expect(sheet.getByText(/逐步状态|重连后显示步骤|还没有计划/)).toHaveCount(1);
  expect(errors).toEqual([]);
});
