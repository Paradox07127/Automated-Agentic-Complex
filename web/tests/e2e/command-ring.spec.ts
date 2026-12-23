import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

async function open(page: Page, params: Record<string, string>, path = '/cmd') {
  await page.goto('about:blank');
  await page.goto(`stack.html#${path}?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

test('wheel: 6 opens the chat page; Esc closes it', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { mode: 'ring' });
  await page.getByRole('menu', { name: '她的轮盘' }).press('Escape');
  await expect(page.getByRole('menu', { name: '她的轮盘' })).toHaveCount(0);

  await open(page, { mode: 'ring' });
  await page.getByRole('menu', { name: '她的轮盘' }).press('6');
  await expect(page).toHaveURL(/main\.html#\/chat/);
  expect(errors).toEqual([]);
});

test('快速输入: ⏎ while composing does not send; a sent line goes into the talk window and the box starts afresh', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { mode: 'input' }, '/bubble');
  const box = page.getByRole('textbox');
  await box.click();
  await box.fill('你好');
  // A real composition, as an input method starts one; the ⏎ that picks its candidate carries keyCode 229.
  const ime = await page.context().newCDPSession(page);
  await ime.send('Input.imeSetComposition', { text: 'hao', selectionStart: 3, selectionEnd: 3 });
  await ime.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: 'Enter', windowsVirtualKeyCode: 229 });
  await expect(page.getByRole('status')).toHaveCount(0);
  await ime.send('Input.insertText', { text: '呀' });
  await expect(box).toHaveValue('你好呀');
  await box.press('Enter');
  await expect(page.locator('[data-talk="window"] [role="log"]')).toContainText('你好呀');
  await expect(page.getByRole('textbox')).toHaveValue('');
  expect(errors).toEqual([]);
});
