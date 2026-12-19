import { expect, test } from '@playwright/test';

// The card table's HUD (`stack.html#/cards`) as the stylesheet lays it out.

// The game's art never ships in the repo: game-ui/ answers with an empty description and a 1 x 1 transparent picture.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
test.beforeEach(async ({ page }) => {
  await page.route('**/game-ui/**', (route) =>
    route.request().url().endsWith('.json')
      ? route.fulfill({ contentType: 'application/json', body: '{}' })
      : route.fulfill({ contentType: 'image/png', body: PIXEL }),
  );
});

test('a table key that cannot be pressed still shows keyboard focus', async ({ page }) => {
  await page.goto('about:blank');
  await page.goto('stack.html#/cards?demo=turn&still=1');
  const stand = page.locator('button[data-key="stand"]');
  await expect(stand).toBeVisible();
  for (const state of ['empty', 'notSelect']) {
    // No demo holds 停牌 in these states, so the key is put in each as the table would.
    await stand.evaluate((b, s) => b.parentElement!.setAttribute('data-state', s), state);
    await page.locator('body').focus();
    for (let i = 0; i < 10 && !(await stand.evaluate((b) => b === document.activeElement)); i++) await page.keyboard.press('Tab');
    await expect(stand).toBeFocused();
    expect(await stand.evaluate((b) => getComputedStyle(b).outlineStyle), state).not.toBe('none');
  }
});
