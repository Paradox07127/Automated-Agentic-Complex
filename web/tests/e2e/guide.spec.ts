import { expect, test, type Locator, type Page } from '@playwright/test';
import { TOURS } from '../../src/guide/tours';
import words from '../../../protocol/i18n/zh-Hans/guide.json' with { type: 'json' };

// The fake bridge's current character, 祀, is a woman: {{ta}} reads 她.
const said = (tour: string, n: number): string => (words.tours as Record<string, Record<string, string>>)[tour]![String(n)]!.replaceAll('{{ta}}', '她');

// Page tours (fake bridge, `guide=new`: no tour seen yet): every step of every tour opens with its anchor on the page and its
// card inside the window; a renamed or removed `data-guide` fails here. 跳过 keeps the tour shut; 重看本页导览 in the
// 公告 window opens it again. A manual entry's 带我用 runs its strong tour on the tour's page, to its end or to Esc.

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

/** The manual entry whose 带我用 starts each strong tour. */
const ENTRY: Record<string, string> = {
  'teach-voice': 'voice',
  'teach-reading': 'screen-reading',
  'teach-import': 'import-pack',
  'teach-model': 'ai-chat',
  'teach-kernel': 'other-kernels',
  'teach-dance': 'mmd',
  'teach-cardgame': 'card-game',
  'teach-live': 'screen-live',
};
const STRONG = TOURS.filter((t) => t.kind === 'strong');
/** Steps (from 0) whose feature the walk turns on when it is off, since its next row needs it on. */
const TURN_ON: Record<string, number> = { 'teach-model': 0, 'teach-reading': 0, 'teach-cardgame': 0, 'teach-live': 0 };

/** A step's target, as the tour finds it: its `data-guide` (a feature card's head), else for `set-<row id>` the settings row. */
const targetOf = (page: Page, id: string) =>
  page.locator(`[data-guide="${id}"]`).filter({ visible: true }).or(page.locator(`[data-nav-target="${id}"]:not(:has([data-guide="${id}"]))`).filter({ visible: true })).first();

/** From 主页, opens the entry in the 公告 window and starts the entry's strong tour. */
async function teach(page: Page, tour: string) {
  await open(page, 'home', 'still=1');
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
  await page.evaluate((entryId) => void window.dispatchEvent(new CustomEvent('agentic-complex:help-open', { detail: { entryId } })), ENTRY[tour]);
  const panel = page.getByRole('dialog', { name: '公告' });
  await panel.getByRole('button', { name: '带我用' }).click();
  await expect(panel).toHaveCount(0);
}

for (const tour of STRONG) {
  test(`${tour.id}: 带我用 opens it on its page; each step's target or 下一步 moves on, its card stays in the window`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    await teach(page, tour.id);
    await expect(page.locator(`main[data-route-id="${tour.page}"]`)).toBeVisible();
    const card = page.locator(`[data-guide-card="${tour.id}"]`);
    for (const [i, step] of tour.steps.entries()) {
      await expect(card, `step ${i + 1}`).toContainText(said(tour.id, i + 1).split('{')[0]!, { timeout: 15_000 });
      await inWindow(page, card);
      const last = i === tour.steps.length - 1;
      if (step.next && TURN_ON[tour.id] === i) {
        // On 功能 the detail's key turns the feature on (开启, or 开启 with what it needs) and the tour moves on once that is
        // saved; 下一步 shows only while it is on.
        const turnOn = targetOf(page, step.target!).getByRole('button', { name: /^开启/ });
        await expect(turnOn.or(card.getByRole('button', { name: '下一步' })).first()).toBeVisible();
        if (await turnOn.count()) {
          await expect(card.getByRole('button', { name: '下一步' })).toHaveCount(0);
          await turnOn.click();
        } else await card.getByRole('button', { name: '下一步' }).click();
      } else if (step.next) {
        await expect(targetOf(page, step.target!), `anchor ${step.target}`).toBeVisible();
        await card.getByRole('button', { name: last ? '完成' : '下一步' }).click();
      } else if (step.target) {
        await expect(card.getByRole('button', { name: '下一步' })).toHaveCount(0);
        await targetOf(page, step.target).click();
      } else {
        // A step without a target takes a click anywhere once armed.
        await expect(card).toContainText(words.run.armed);
        await page.locator('[data-guide-block]').first().click({ position: { x: 5, y: 5 } });
      }
    }
    await expect(card).toHaveCount(0);
    await expect(page.locator('[data-guide-layer]')).toHaveCount(0);
  });
}

test('Esc ends a strong tour midway and leaves the page as it is', async ({ page }) => {
  const tour = STRONG.find((t) => t.id === 'teach-voice')!;
  await teach(page, tour.id);
  const card = page.locator(`[data-guide-card="${tour.id}"]`);
  await expect(card).toContainText(said(tour.id, 1), { timeout: 15_000 });
  await card.getByRole('button', { name: '下一步' }).click();
  await expect(card).toContainText(said(tour.id, 2));
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(page.locator('[data-guide-layer]')).toHaveCount(0);
  await expect(page.locator(`main[data-route-id="${tour.page}"]`)).toBeVisible();
});
