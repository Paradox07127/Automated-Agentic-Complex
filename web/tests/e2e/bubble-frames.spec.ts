import { expect, test, type Page } from '@playwright/test';

// The bubble's and the chip's frames as drawn: the long reply's float inside its panel, the 通讯窗's white capsule under
// the pointer, and the chip's marks with Increase Contrast on.

// The game's art never ships in the repo: game-ui/ answers with an empty description and a 1 x 1 transparent picture.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
test.beforeEach(async ({ page }) => {
  await page.route('**/game-ui/**', (route) =>
    route.request().url().endsWith('.json')
      ? route.fulfill({ contentType: 'application/json', body: '{}' })
      : route.fulfill({ contentType: 'image/png', body: PIXEL }),
  );
});

async function open(page: Page, path: string, params: Record<string, string>) {
  await page.goto('about:blank');
  await page.goto(`stack.html#${path}?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

test.describe('on an 800 px high screen', () => {
  // The long float's height cap is 60% of the screen, so the demo's reply outgrows it here.
  test.use({ screen: { width: 1280, height: 800 } });

  test('a long reply at its full height keeps its float inside the panel', async ({ page }) => {
    await open(page, '/bubble', { demo: 'long' });
    const root = page.locator('[data-surface-root="bubble"][data-mode="long"]');
    const frame = root.locator('[data-talk]');
    await expect(frame).toBeVisible();
    const log = frame.getByRole('log');
    expect(await log.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    const panel = (await root.boundingBox())!;
    const box = (await frame.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(panel.y + panel.height);
  });
});

test('通讯窗: the white capsule stays white under the pointer', async ({ page }) => {
  await open(page, '/bubble', { mode: 'input' });
  const box = page.locator('[data-comm] [data-slot="input"] [data-hud] > span').first();
  await expect(box).toBeVisible();
  const before = await box.evaluate((el) => getComputedStyle(el).backgroundColor);
  await box.hover();
  await expect.poll(() => box.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(before);
  expect(await box.evaluate((el) => getComputedStyle(el).backgroundImage)).toBe('none');
});

test('with Increase Contrast on, the chip\'s status disc is opaque', async ({ page }) => {
  await page.emulateMedia({ contrast: 'more' });
  await open(page, '/chip', { dock: 'closed' });
  const disc = page.locator('[data-stub="StatusMark"]').first().locator(':scope > *').first();
  await expect(disc).toBeVisible();
  const alpha = await disc.evaluate((el) => {
    const c = getComputedStyle(el).backgroundColor;
    const probe = document.createElement('canvas').getContext('2d')!;
    probe.fillStyle = c;
    probe.fillRect(0, 0, 1, 1);
    return probe.getImageData(0, 0, 1, 1).data[3]! / 255;
  });
  expect(alpha).toBe(1);
});
