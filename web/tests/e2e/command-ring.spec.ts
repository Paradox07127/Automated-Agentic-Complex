import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

// Her wheel on `stack.html#/cmd` (one level of 8 slots), and 快速输入, which opens in the bubble (`#/bubble`).

async function open(page: Page, params: Record<string, string>, path = '/cmd') {
  await page.goto('about:blank');
  await page.goto(`stack.html#${path}?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

/** 快速输入 in the bubble, opened by the fake bridge's `open input` command. */
const openInput = (page: Page, params: Record<string, string> = {}) => open(page, { ...params, mode: 'input' }, '/bubble');

test('wheel: 6 opens the chat page; Esc closes it', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { mode: 'ring' });
  await page.getByRole('menu', { name: '角色的轮盘' }).press('Escape');
  await expect(page.getByRole('menu', { name: '角色的轮盘' })).toHaveCount(0);

  await open(page, { mode: 'ring' });
  await page.getByRole('menu', { name: '角色的轮盘' }).press('6');
  await expect(page).toHaveURL(/main\.html#\/chat/);
  expect(errors).toEqual([]);
});

test('快速输入: ⏎ while composing does not send; a sent line goes into the 通讯窗 log and the box starts afresh', async ({ page }) => {
  const errors = collectErrors(page);
  await openInput(page);
  const box = page.getByRole('textbox');
  await box.click();
  await box.fill('你好');
  await box.dispatchEvent('compositionstart', { data: '' });
  await box.press('Enter');
  await expect(page.getByRole('status')).toHaveCount(0);
  // A real input method takes this ⏎; the synthetic one only adds a line break.
  await expect(box).toHaveValue(/^你好\s*$/);
  await box.dispatchEvent('compositionend', { data: '' });
  await page.waitForTimeout(100);
  await box.press('Enter');
  await expect(page.locator('[data-comm-log]')).toContainText('你好');
  await expect(page.getByRole('textbox')).toHaveValue('');
  expect(errors).toEqual([]);
});
