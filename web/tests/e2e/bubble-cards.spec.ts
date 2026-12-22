import { expect, test, type Page } from '@playwright/test';
import en from '../../../protocol/i18n/en/features.json' with { type: 'json' };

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
  const row = (await card.getByRole('button', { name: '问她…' }).boundingBox())!;
  expect(row.y + row.height).toBeLessThanOrEqual(box.y + box.height);
  expect(row.y).toBeGreaterThanOrEqual(box.y);
});

test('a dangerous call\'s longest rule shows whole, in English too', async ({ page }) => {
  await open(page, { demo: 'confirm-danger', lang: 'en' });
  const alarm = page.locator('[data-confirm] [data-risk]');
  await expect(alarm).toBeVisible();
  const rule = en.approval.dangerRule.recursive_permissions;
  await alarm.evaluate((p, text) => { p.textContent = text; }, rule);
  const fit = await alarm.evaluate((p) => ({ wide: p.scrollWidth, shown: p.clientWidth, tall: p.scrollHeight, high: p.clientHeight }));
  expect(fit.wide).toBeLessThanOrEqual(fit.shown);
  expect(fit.tall).toBeLessThanOrEqual(fit.high);
  await expect(alarm).toHaveText(rule);
});

test('确认批准 keeps 拒绝 and itself inside the card, in each language', async ({ page }) => {
  for (const lang of ['zh-Hans', 'en', 'ja']) {
    await open(page, { demo: 'confirm-danger', lang });
    const card = page.locator('[data-confirm]');
    await expect(card).toBeVisible();
    const [deny, allow] = await card.locator('[data-stub="PopWin"] > :last-child button').all();
    await allow!.click();
    await expect(allow!).toContainText(/确认批准|Confirm|承認確定/);
    const box = (await card.boundingBox())!;
    const left = (await deny!.boundingBox())!;
    const right = (await allow!.boundingBox())!;
    expect(left.x, `${lang}: ${left.width} + ${right.width} in ${box.width}`).toBeGreaterThanOrEqual(box.x);
    expect(right.x + right.width, lang).toBeLessThanOrEqual(box.x + box.width);
  }
});
