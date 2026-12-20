import { expect, test } from '@playwright/test';

// The card table's info panel and round summary (`stack.html#/cards`) as the stylesheet lays them out.

// The game's art never ships in the repo: game-ui/ answers with an empty description and a 1 x 1 transparent picture.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
test.beforeEach(async ({ page }) => {
  await page.route('**/game-ui/**', (route) =>
    route.request().url().endsWith('.json')
      ? route.fulfill({ contentType: 'application/json', body: '{}' })
      : route.fulfill({ contentType: 'image/png', body: PIXEL }),
  );
});

test('the info panel shows a long name whole, inside its card', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('about:blank');
  await page.goto('stack.html#/cards?demo=turn&still=1');
  await page.getByRole('button', { name: '你的玩家信息' }).click();
  const name = page.getByRole('dialog', { name: '你的玩家信息' }).locator('header > b');
  // The demo's names are short: the panel gets a 40-character one in their place.
  await name.evaluate((b) => (b.textContent = '名'.repeat(40)));
  const fit = await name.evaluate((b) => {
    const card = b.parentElement!.getBoundingClientRect();
    const box = b.getBoundingClientRect();
    return { scroll: b.scrollHeight, client: b.clientHeight, inside: box.top >= card.top && box.bottom <= card.bottom && box.right <= card.right };
  });
  expect(fit.scroll, JSON.stringify(fit)).toBeLessThanOrEqual(fit.client);
  expect(fit.inside, JSON.stringify(fit)).toBe(true);
});

test('under Reduce Motion the round summary shows the settled points at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('about:blank');
  await page.goto('stack.html#/cards?demo=settle');
  const points = page.getByRole('region', { name: '2轮点数小结' }).locator('li[data-who="user"] [data-extra] > b:not([aria-hidden])');
  await expect(points).toBeVisible();
  expect(await points.evaluate((b) => getComputedStyle(b).opacity)).toBe('1');
});
