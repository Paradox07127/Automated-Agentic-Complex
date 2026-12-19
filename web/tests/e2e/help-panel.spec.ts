import { expect, test, type Page } from '@playwright/test';
import { saveShot } from './shots';

// The help panel (fake bridge): the top bar's 「?」 opens it on 本页, whose 重看本页导览 starts the page's tour; an entry's
// 带我去 lands on its setting; 主页 has its own 「?」; 排障 shows the fake errors' fix buttons. Nothing in it leaves its box.

async function open(page: Page, route: string, query = '') {
  await page.goto('about:blank');
  await page.goto(`main.html#/${route}?still=1${query ? `&${query}` : ''}`);
  await expect(page.locator(`main[data-route-id="${route}"]`)).toBeVisible();
}

const panel = (page: Page) => page.getByRole('dialog', { name: '帮助' });

async function help(page: Page) {
  await page.getByRole('button', { name: '帮助', exact: true }).click();
  await expect(panel(page)).toBeVisible();
}

/** Text in the panel that runs past its own box or past the panel's sides. */
function overflow(page: Page): Promise<string[]> {
  return panel(page).evaluate((root) => {
    const box = root.getBoundingClientRect();
    const hits: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('*')) {
      if (![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      const clips = getComputedStyle(el).overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1;
      if (clips || r.left < box.left - 1 || r.right > box.right + 1) hits.push(`${el.tagName} "${el.textContent!.trim().slice(0, 24)}"`);
    }
    return hits;
  });
}

test('「?」 on 对话 opens 本页, whose 重看本页导览 starts the chat tour', async ({ page }) => {
  await open(page, 'chat');
  await help(page);
  await expect(panel(page).getByRole('tab', { name: '本页' })).toHaveAttribute('aria-selected', 'true');
  // The chat tour's steps, less 无可用模型's, whose banner a model in the fake bridge keeps off the page.
  const steps = panel(page).locator('[data-help-steps] li');
  await expect(steps).toHaveCount(2);
  await expect(steps.first()).toContainText('在这里打字');
  await panel(page).getByRole('button', { name: '重看本页导览' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator('[data-guide-card="chat"]')).toBeVisible({ timeout: 15_000 });
});

test('an entry’s 带我去 lands on its setting', async ({ page }) => {
  await open(page, 'chat');
  await help(page);
  await panel(page).getByRole('tab', { name: '手册' }).click();
  await panel(page).locator('[data-entry="ai-chat"]').click();
  await expect(panel(page).getByRole('heading', { name: 'AI 对话' })).toBeVisible();
  await panel(page).getByRole('button', { name: '带我去' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator('main[data-route-id="features"]')).toBeVisible();
  await expect(page.locator('[data-nav-hl]')).toHaveAttribute('data-nav-target', 'set-plugins.light_ai');
});

test('an entry’s 带我去 to a feature’s row picks the feature on the canvas and lands on that row in its details', async ({ page }) => {
  await open(page, 'chat');
  await help(page);
  await panel(page).getByRole('tab', { name: '手册' }).click();
  await panel(page).locator('[data-entry="no-voice"]').click();
  await panel(page).getByRole('button', { name: '带我去' }).click();
  await expect(page.locator('main[data-route-id="features"]')).toBeVisible();
  await expect(page.locator('[data-node="voice"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-nav-hl]')).toHaveAttribute('data-nav-target', 'set-tts');
  await expect(page.locator('[data-nav-hl]')).toBeInViewport();
});

test('主页 has its own 「?」 that opens the panel', async ({ page }) => {
  await open(page, 'home');
  await help(page);
  await expect(panel(page).getByRole('button', { name: '重看本页导览' })).toBeVisible();
});

test('排障 shows the fake errors with their fix buttons', async ({ page }) => {
  await open(page, 'chat');
  await help(page);
  await panel(page).getByRole('tab', { name: '排障' }).click();
  const cards = panel(page).locator('[data-stub="FixCard"]');
  await expect(cards.first()).toBeVisible();
  expect(await cards.count()).toBeLessThanOrEqual(5);
  const codes = await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-code')));
  expect(new Set(codes).size).toBe(codes.length);
  await expect(panel(page).getByRole('button', { name: '复制诊断信息' }).first()).toBeVisible();
  await expect(panel(page).locator('[data-entry="model-offline"]')).toBeVisible();
});

for (const [w, h] of [[1280, 800], [900, 600]] as const) {
  test(`${w}×${h}: every tab and the longest entry stay in their boxes`, async ({ page }, info) => {
    await page.setViewportSize({ width: w, height: h });
    const shot = (name: string) => saveShot(page, { path: info.outputPath(`${name}-${w}x${h}.png`) });
    await open(page, 'chat');
    await help(page);
    expect(await overflow(page)).toEqual([]);
    await shot('chat-page');
    await panel(page).getByRole('tab', { name: '手册' }).click();
    expect(await overflow(page)).toEqual([]);
    await shot('chat-manual');
    await panel(page).locator('[data-entry="voice"]').click();
    await expect(panel(page).getByRole('heading', { name: '语音：听她说、对她说' })).toBeVisible();
    expect(await overflow(page)).toEqual([]);
    await shot('chat-entry');
    await panel(page).getByRole('tab', { name: '排障' }).click();
    await expect(panel(page).locator('[data-stub="FixCard"]').first()).toBeVisible();
    expect(await overflow(page)).toEqual([]);
    await shot('chat-trouble');
    await open(page, 'home');
    await expect(page.getByRole('button', { name: '帮助', exact: true })).toBeVisible();
    await shot('home');
    await help(page);
    expect(await overflow(page)).toEqual([]);
    await shot('home-panel');
  });
}
