import { expect, test, type Locator, type Page } from '@playwright/test';
import { TOURS } from '../../src/guide/tours';
import words from '../../../protocol/i18n/zh-Hans/guide.json' with { type: 'json' };

const said = (tour: string, n: number): string => (words.tours as Record<string, Record<string, string>>)[tour]![String(n)]!;

// Page tours (fake bridge, `guide=new`: no tour seen yet): every step of every tour opens with its anchor on the page and its
// card inside the window; a renamed or removed `data-guide` fails here. 跳过 keeps the tour shut; 重看本页导览 in the top bar's
// 「?」 panel opens it again.

/** The URL that shows every step of a tour: 无可用模型 for 对话's third step, 屏幕感知 on for 记忆's 回顾. */
const QUERY: Record<string, string> = { chat: 'guide=new&demo=nomodel', memory: 'guide=new&plugins=screen_awareness' };

async function open(page: Page, route: string, query: string) {
  await page.goto('about:blank');
  await page.goto(`main.html#/${route}?${query}`);
}

async function inWindow(page: Page, el: Locator) {
  const b = await el.boundingBox();
  const v = page.viewportSize()!;
  expect(b).not.toBeNull();
  expect(b!.x).toBeGreaterThanOrEqual(0);
  expect(b!.y).toBeGreaterThanOrEqual(0);
  expect(b!.x + b!.width).toBeLessThanOrEqual(v.width);
  expect(b!.y + b!.height).toBeLessThanOrEqual(v.height);
}

for (const tour of TOURS.filter((t) => t.kind === 'weak')) {
  test(`${tour.id}: each step frames its anchor and its card stays in the window`, async ({ page }) => {
    await open(page, tour.page, QUERY[tour.id] ?? 'guide=new');
    const card = page.locator(`[data-guide-card="${tour.id}"]`);
    for (const [i, step] of tour.steps.entries()) {
      await expect(card, `step ${i + 1}`).toContainText(said(tour.id, i + 1).split('{')[0]!, { timeout: 15_000 });
      if (step.target) await expect(page.locator(`[data-guide="${step.target}"]`).first(), `anchor ${step.target}`).toBeVisible();
      await inWindow(page, card);
      await card.getByRole('button', { name: i === tour.steps.length - 1 ? '完成' : '下一步' }).click();
    }
    await expect(card).toHaveCount(0);
  });
}

test('跳过 keeps the tour shut on the next visit; 「?」 opens it again', async ({ page }) => {
  await open(page, 'chat', 'guide=new');
  const card = page.locator('[data-guide-card="chat"]');
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole('button', { name: '跳过' }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: '回主页' }).click();
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
  await page.evaluate(() => void (window.location.hash = '#/chat'));
  await expect(page.locator('main[data-route-id="chat"]')).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: '帮助' }).click();
  await page.getByRole('dialog', { name: '帮助' }).getByRole('button', { name: '重看本页导览' }).click();
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(page.locator('main[data-route-id="chat"]')).toBeVisible();
});

test('at the smallest window the home tour card stays inside it', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await open(page, 'home', 'guide=new');
  const card = page.locator('[data-guide-card="home"]');
  for (const [i] of TOURS.find((t) => t.id === 'home')!.steps.entries()) {
    await expect(card).toBeVisible({ timeout: 15_000 });
    await inWindow(page, card);
    await card.getByRole('button', { name: i === 2 ? '完成' : '下一步' }).click();
  }
});
