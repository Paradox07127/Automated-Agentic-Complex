import { expect, test, type Locator, type Page } from '@playwright/test';
import { TOURS } from '../../src/guide/tours';
import words from '../../../protocol/i18n/zh-Hans/guide.json' with { type: 'json' };

// The fake bridge's current character, 祀, is a woman: {{ta}} reads 她.
const said = (tour: string, n: number): string => (words.tours as Record<string, Record<string, string>>)[tour]![String(n)]!.replaceAll('{{ta}}', '她');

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

for (const tour of TOURS.filter((t) => !t.start)) {
  test(`${tour.id}: each step frames its anchor and its card stays in the window`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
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

test('跳过 keeps the tour shut on the next visit; 重看本页导览 opens it again', async ({ page }) => {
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
  await page.evaluate(() => void window.dispatchEvent(new Event('agentic-complex:help-open')));
  await page.getByRole('dialog', { name: '公告' }).getByRole('tab', { name: /使用手册/ }).click();
  await page.getByRole('dialog', { name: '公告' }).getByRole('button', { name: '重看本页导览' }).click();
  await expect(card).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(page.locator('main[data-route-id="chat"]')).toBeVisible();
});

/** The manual entry whose 带我用 starts each tour that has one. */
const ENTRY: Record<string, string> = { 'teach-voice': 'voice', 'teach-import': 'import-pack', 'teach-model': 'ai-chat', 'teach-kernel': 'other-kernels' };
const ASKED = TOURS.filter((t) => t.start);

/** From 主页, opens the entry in the 公告 window and starts its tour. */
async function teach(page: Page, tour: string, plugins = 'all') {
  await open(page, 'home', `still=1&plugins=${plugins}`);
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
  await page.evaluate((entryId) => void window.dispatchEvent(new CustomEvent('agentic-complex:help-open', { detail: { entryId } })), ENTRY[tour]);
  const panel = page.getByRole('dialog', { name: '公告' });
  await panel.getByRole('button', { name: '带我用' }).click();
  await expect(panel).toHaveCount(0);
}

for (const tour of ASKED) {
  test(`${tour.id}: 带我用 opens it on its page; each step's target or 下一步 moves on, its card stays in the window`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    await teach(page, tour.id);
    await expect(page.locator(`main[data-route-id="${tour.page}"]`)).toBeVisible();
    const card = page.locator(`[data-guide-card="${tour.id}"]`);
    for (const [i, step] of tour.steps.entries()) {
      await expect(card, `step ${i + 1}`).toContainText(said(tour.id, i + 1).split('{')[0]!, { timeout: 15_000 });
      await inWindow(page, card);
      if (step.gesture) await page.locator(`[data-guide="${step.target}"]`).filter({ visible: true }).click();
      else await card.getByRole('button', { name: i === tour.steps.length - 1 ? '完成' : '下一步' }).click();
    }
    await expect(page.locator('[data-guide-layer]')).toHaveCount(0);
  });

  test(`${tour.id}: 下一步 alone reaches its last step`, async ({ page }) => {
    await teach(page, tour.id);
    const card = page.locator(`[data-guide-card="${tour.id}"]`);
    await expect(card).toBeVisible({ timeout: 15_000 });
    const done = card.getByRole('button', { name: '完成' });
    for (let n = 1; n < tour.steps.length && !(await done.isVisible()); n++) {
      const was = await card.textContent();
      await card.getByRole('button', { name: '下一步' }).click();
      await expect(card).not.toHaveText(was!);
    }
    await expect(card).toContainText(said(tour.id, tour.steps.length).split('{')[0]!);
    await done.click();
    await expect(page.locator('[data-guide-layer]')).toHaveCount(0);
  });
}

for (const [tour, feature] of [['teach-voice', 'voice'], ['teach-model', 'light_ai']] as const)
  test(`${tour}: turning the feature on leads to its choice`, async ({ page }) => {
    await teach(page, tour, `-${feature}`);
    const card = page.locator(`[data-guide-card="${tour}"]`);
    await expect(card).toContainText(said(tour, 1).split('{')[0]!, { timeout: 15_000 });
    await page.locator(`[data-guide="set-plugins.${feature}"] button`).click();
    await expect(card).toContainText(said(tour, 2).split('{')[0]!, { timeout: 15_000 });
  });

test('the page takes clicks beside a tour that is open, and Esc ends the tour and leaves the page as it is', async ({ page }) => {
  await teach(page, 'teach-voice');
  const card = page.locator('[data-guide-card="teach-voice"]');
  await expect(card).toContainText(said('teach-voice', 1), { timeout: 15_000 });
  await page.locator('[data-node="dance"]').click();
  await expect(page.getByRole('complementary', { name: '舞蹈' })).toBeVisible();
  await expect(page.locator('[data-guide-layer]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-guide-layer]')).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: '舞蹈' })).toBeVisible();
});
