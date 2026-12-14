import { expect, test } from '@playwright/test';
import { T1, T2 } from '../../src/mock/fixtures/ids';
import { collectErrors } from './shots.ts';

test('approval: Esc outside the approval card only leaves; on the card it denies, as its 拒绝 key says', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto(`main.html#/tasks?plugins=all&sel=${encodeURIComponent(T2)}&still=1`);
  await page.locator(`[data-row="${T2}"]`).focus();
  await page.keyboard.press('Escape');
  await expect(page.getByText(/^已拒绝/)).toHaveCount(0);
  await expect(page).not.toHaveURL(/#\/tasks/);
  await page.goBack();
  const card = page.getByRole('region', { name: '详情' }).locator('[data-stub="ApprovalCard"]');
  await card.focus();
  await page.keyboard.press('Escape');
  await expect(page.getByText(/^已拒绝/)).toBeVisible();
  expect(errors).toEqual([]);
});

test('tasks: the empty 定时 headline wraps at 800×600 and keeps both marks round', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  await page.goto('main.html#/tasks?plugins=all&still=1&tab=sched&state=empty');
  const line = page.locator('[data-page="tasks"] b', { hasText: '每周五下午整理周报' });
  await expect(line).toBeVisible();
  expect((await line.boundingBox())!.height).toBeGreaterThan(40);
  const marks = await line.evaluate((b) => ['::before', '::after'].map((p) => getComputedStyle(b, p).width));
  expect(marks).toEqual(['16px', '16px']);
});

test('tasks: the step her question waits on draws no plate of its own; the question paper sits under its title', async ({ page }) => {
  await page.goto(`main.html#/tasks?plugins=all&sel=${encodeURIComponent(T1)}&still=1`);
  const paper = page.locator('[data-stub="QuestionBox"]').first();
  await expect(paper).toBeVisible();
  const body = paper.locator('xpath=ancestor::*[@data-s="waiting"][1]/div[2]');
  expect(await body.evaluate((e) => [getComputedStyle(e).backgroundColor, getComputedStyle(e).boxShadow])).toEqual(['rgba(0, 0, 0, 0)', 'none']);
});
