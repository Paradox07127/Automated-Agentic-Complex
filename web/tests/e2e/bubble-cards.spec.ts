import { expect, test, type Page } from '@playwright/test';
import en from '../../../protocol/i18n/en/features.json' with { type: 'json' };

// The bubble's 拖给角色 and 要你批准 cards as laid out: a long drop scrolls inside the card under its tag row, the tail
// hangs below the card, and a dangerous call's rule shows whole.

// The game's art never ships in the repo: game-ui/ answers with an empty description and a 1 x 1 transparent picture.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
test.beforeEach(async ({ page }) => {
  await page.route('**/game-ui/**', (route) =>
    route.request().url().endsWith('.json')
      ? route.fulfill({ contentType: 'application/json', body: '{}' })
      : route.fulfill({ contentType: 'image/png', body: PIXEL }),
  );
});

async function open(page: Page, params: Record<string, string>) {
  await page.goto('about:blank');
  await page.goto(`stack.html#/bubble?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

test('a long drop scrolls inside the card and its choices stay inside it', async ({ page }) => {
  await open(page, { demo: 'drop' });
  const card = page.locator('[data-drop]');
  const quote = card.locator('q');
  await expect(quote).toBeVisible();
  await quote.evaluate((q) => { q.textContent = '据点之间的物流线路在高峰时段会出现拥堵。'.repeat(100); });
  const scroll = await quote.evaluate((q) => ({ height: q.parentElement!.scrollHeight, shown: q.parentElement!.clientHeight }));
  expect(scroll.height).toBeGreaterThan(scroll.shown);
  const box = (await card.boundingBox())!;
  const row = (await card.getByRole('button', { name: '问角色…' }).boundingBox())!;
  expect(row.y + row.height).toBeLessThanOrEqual(box.y + box.height);
  expect(row.y).toBeGreaterThanOrEqual(box.y);
});

test('the drop card\'s tag is one row with its ✕ at the row\'s right end', async ({ page }) => {
  await open(page, { demo: 'drop' });
  const card = page.locator('[data-drop]');
  const close = card.getByRole('button', { name: '关闭' });
  await expect(close).toBeVisible();
  const tag = close.locator('xpath=ancestor::p[1]');
  expect(await tag.evaluate((p) => getComputedStyle(p).display)).toBe('flex');
  const row = (await tag.boundingBox())!;
  const x = (await close.boundingBox())!;
  expect(Math.abs(x.x + x.width - (row.x + row.width))).toBeLessThanOrEqual(1);
});

test('the drop card\'s tail hangs below the card', async ({ page }) => {
  await open(page, { demo: 'drop' });
  const card = page.locator('[data-drop]');
  await expect(card).toBeVisible();
  const tail = card.locator(':scope > svg');
  await expect(tail).toHaveCount(1);
  const box = (await card.boundingBox())!;
  const t = (await tail.boundingBox())!;
  // It overlaps only the paper's bottom border, so the two join.
  expect(t.y).toBeGreaterThanOrEqual(box.y + box.height - 1);
});

test('a dangerous call\'s longest rule shows whole, in English too', async ({ page }) => {
  await open(page, { demo: 'confirm-danger', lang: 'en' });
  const alarm = page.locator('[data-confirm] [data-depth] > p').first();
  await expect(alarm).toBeVisible();
  const rule = en.approval.dangerRule.recursive_permissions;
  await alarm.evaluate((p, text) => { p.textContent = text; }, rule);
  const fit = await alarm.evaluate((p) => ({ wide: p.scrollWidth, shown: p.clientWidth, tall: p.scrollHeight, high: p.clientHeight }));
  expect(fit.wide).toBeLessThanOrEqual(fit.shown);
  expect(fit.tall).toBeLessThanOrEqual(fit.high);
  await expect(alarm).toHaveText(rule);
});
