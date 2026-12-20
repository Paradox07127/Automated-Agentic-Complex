import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

// 对话: character tabs in the header, her topics │ stream.

test('Q and E step through the character tabs and the thread follows her topic', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/chat?plugins=all&still=1');
  const thread = page.getByRole('region', { name: '消息' });
  await expect(thread.getByText('按项目分组，不要按日期。')).toBeVisible();
  await page.locator('body').press('e');
  await expect(page.getByRole('tab', { name: '佩丽卡' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('navigation', { name: '话题' }).getByText('协议核心的交接')).toBeVisible();
  await expect(thread.getByText('不急。看完告诉我一声就行。')).toBeVisible();
  await page.locator('body').press('q');
  await expect(page.getByRole('tab', { name: /^祀/ })).toHaveAttribute('aria-selected', 'true');
  expect(errors).toEqual([]);
});

test('1024: an open question is one line in the stream that opens the tasks page', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.goto('main.html#/chat?plugins=all&still=1');
  const thread = page.getByRole('region', { name: '消息' });
  const line = thread.getByRole('button', { name: /去任务页看 · 等你回答 1 件/ });
  await expect(line).toBeVisible();
  await line.click();
  await expect(page).toHaveURL(/#\/tasks\?sel=job/);
});
