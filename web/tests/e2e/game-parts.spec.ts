import { expect, test, type Page } from '@playwright/test';

// Game parts in the component catalog whose behaviour is CSS layout or cascade: the in-app Reduce Motion, a meter's
// threshold tick against its fill, the list key's hit shape.

const open = async (page: Page, c: string, d: string, extra = '&still=1') => {
  await page.goto('about:blank');
  await page.goto(`tests/fixtures/catalog/index.html#?c=${c}&d=${d}${extra}`);
  await expect(page.locator(`[data-demo="${c}-${d}"]`)).toBeVisible();
};

const reduce = (page: Page) => page.evaluate(() => document.documentElement.setAttribute('data-reduce-motion', ''));
const kit = (page: Page) => page.evaluate(() => (document.documentElement.dataset.kit = ''));

test.describe('the in-app Reduce Motion with the system setting off', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('the wheel slots do not pop in', async ({ page }) => {
    await open(page, 'GameWheel', 'idle', '');
    await reduce(page);
    const slot = page.locator('[data-demo="GameWheel-idle"] [role="menuitem"]').first();
    expect(await slot.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  });

  test('a missing wire does not march', async ({ page }) => {
    await open(page, 'Canvas', 'motion', '');
    await reduce(page);
    const wire = page.locator('[data-demo="Canvas-motion"] path[data-wire][data-state="missing"]').first();
    expect(await wire.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  });

  test("the list key's light does not fade", async ({ page }) => {
    await open(page, 'CornerKey', 'list', '');
    await reduce(page);
    const light = page.locator('[data-demo="CornerKey-list"] [data-stub="CornerKey"] > span').nth(1);
    const durations = (await light.evaluate((el) => getComputedStyle(el).transitionDuration)).split(',').map((s) => s.trim());
    expect(durations.every((s) => s === '0s')).toBe(true);
  });
});

for (const sprites of [false, true]) {
  test(`a port meter's threshold tick stands where the fill ends at that share${sprites ? ' under the game sprites' : ''}`, async ({ page }) => {
    await open(page, 'LoadBar', 'port-dark');
    if (sprites) await kit(page);
    const meter = page.locator('[data-demo="LoadBar-port-dark"] [role="meter"]');
    const gap = await meter.evaluate((el) => {
      const tick = el.querySelector<HTMLElement>('[data-threshold]')!;
      const fill = el.firstElementChild as HTMLElement;
      // The demo's tick is at 0.75: fill the meter to that share.
      fill.style.transition = 'none';
      fill.style.width = '75%';
      const t = tick.getBoundingClientRect();
      return Math.abs(t.left + t.width / 2 - fill.getBoundingClientRect().right);
    });
    expect(gap).toBeLessThan(1);
  });
}

test("only the list key's drawn triangle takes a click", async ({ page }) => {
  await open(page, 'CornerKey', 'list');
  const key = page.locator('[data-demo="CornerKey-list"] [data-stub="CornerKey"]');
  await key.evaluate((el) => {
    (window as unknown as { hits: number }).hits = 0;
    el.addEventListener('click', () => ((window as unknown as { hits: number }).hits += 1));
  });
  const box = (await key.boundingBox())!;
  const hits = () => page.evaluate(() => (window as unknown as { hits: number }).hits);
  await page.mouse.click(box.x + 55, box.y + 5);
  expect(await hits()).toBe(0);
  await page.mouse.click(box.x + 10, box.y + 50);
  expect(await hits()).toBe(1);
});

test("under the game sprites only the list key's drawn sprite takes a click", async ({ page }) => {
  await open(page, 'CornerKey', 'list');
  await kit(page);
  const key = page.locator('[data-demo="CornerKey-list"] [data-stub="CornerKey"]');
  await key.evaluate((el) => {
    (window as unknown as { hits: number }).hits = 0;
    el.addEventListener('click', () => ((window as unknown as { hits: number }).hits += 1));
  });
  const box = (await key.boundingBox())!;
  const hits = () => page.evaluate(() => (window as unknown as { hits: number }).hits);
  // The sprite leaves a transparent margin on the left and below its triangle.
  for (const [x, y] of [
    [55, 5],
    [3, 30],
    [30, 55],
  ] as const) {
    await page.mouse.click(box.x + x, box.y + y);
  }
  expect(await hits()).toBe(0);
  await page.mouse.click(box.x + 20, box.y + 40);
  expect(await hits()).toBe(1);
});
