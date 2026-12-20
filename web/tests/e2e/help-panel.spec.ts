import { expect, test, type Page } from '@playwright/test';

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

test('an entry’s 直达该设置 to a feature’s row picks the feature on the canvas and lands on that row in its details', async ({ page }) => {
  await open(page, 'home');
  await help(page);
  await panel(page).getByRole('tab', { name: /使用手册/ }).click();
  await panel(page).locator('[data-entry="no-voice"]').click();
  await panel(page).getByRole('button', { name: '直达该设置' }).click();
  await expect(page.locator('main[data-route-id="features"]')).toBeVisible();
  await expect(page.locator('[data-node="voice"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-nav-hl]')).toHaveAttribute('data-nav-target', 'set-tts');
  await expect(page.locator('[data-nav-hl]')).toBeInViewport();
});

test('every help tab and the longest entry fit in a narrow window', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await open(page, 'home');
  await expect(page.getByRole('button', { name: '帮助', exact: true })).toBeVisible();
  await help(page);
  expect(await overflow(page)).toEqual([]);
  await panel(page).getByRole('tab', { name: /功能图鉴/ }).click();
  expect(await overflow(page)).toEqual([]);
  await panel(page).getByRole('tab', { name: /使用手册/ }).click();
  expect(await overflow(page)).toEqual([]);
  await panel(page).locator('[data-entry="voice"]').click();
  await expect(panel(page).getByRole('heading', { name: '语音：听她说、对她说' })).toBeVisible();
  expect(await overflow(page)).toEqual([]);
  await panel(page).getByRole('tab', { name: /部署与微调/ }).click();
  expect(await overflow(page)).toEqual([]);
  await panel(page).getByRole('tab', { name: /公告与排障/ }).click();
  await expect(panel(page).locator('[data-stub="FixCard"]').first()).toBeVisible();
  expect(await overflow(page)).toEqual([]);
});
