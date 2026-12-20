import { expect, test, type Locator, type Page } from '@playwright/test';

// Shared parts at the smallest window: what the user reads in the foot line, menus, foot bars, think bubbles and the
// canvas HUD is neither cut off nor too faint on its own background.

async function open(page: Page, w: number, h: number, url: string) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto('about:blank');
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** Contrast ratio of the element's text on the background composited from its ancestors' colours. */
function contrast(el: Locator): Promise<number> {
  return el.evaluate((e) => {
    const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const rgba = (c: string) => {
      cv.clearRect(0, 0, 1, 1);
      cv.fillStyle = c;
      cv.fillRect(0, 0, 1, 1);
      const d = cv.getImageData(0, 0, 1, 1).data;
      return [d[0]!, d[1]!, d[2]!, d[3]! / 255];
    };
    const over = (top: number[], under: number[]) => [0, 1, 2].map((i) => top[i]! * top[3]! + under[i]! * (1 - top[3]!)).concat(1);
    const layers: number[][] = [];
    for (let p: Element | null = e; p; p = p.parentElement) {
      const c = rgba(getComputedStyle(p).backgroundColor);
      if (c[3]! > 0) layers.push(c);
      if (c[3]! >= 1) break;
    }
    let bg = [255, 255, 255, 1];
    for (const l of layers.reverse()) bg = over(l, bg);
    const fg = over(rgba(getComputedStyle(e).color), bg);
    const lum = (c: number[]) => {
      const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
    };
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (a! + 0.05) / (b! + 0.05);
  });
}

test('the settings foot line shows a pointed row’s long description in full without changing height', async ({ page }) => {
  await open(page, 900, 600, 'main.html#/settings?plugins=all&group=general&lang=en&still=1');
  const foot = page.locator('[data-stub="SRowFoot"]');
  const idle = await foot.boundingBox();
  await page.locator('[data-foot]').filter({ hasText: 'Hide While Screen Recording' }).hover();
  await expect(foot).toContainText('While you record');
  const fit = await foot.evaluate((f) => f.scrollWidth <= f.clientWidth + 1 && f.scrollHeight <= f.clientHeight + 1);
  expect(fit).toBe(true);
  expect((await foot.boundingBox())!.height).toBeCloseTo(idle!.height, 0);
});

test('the page list shows every description in full and readable', async ({ page }) => {
  await open(page, 900, 600, 'main.html#/tasks?plugins=all&lang=en&still=1');
  await page.locator('nav [aria-haspopup]').first().click();
  const descs = page.locator('[role="menu"] [data-desc]');
  await expect(descs.first()).toBeVisible();
  for (const d of await descs.all()) {
    expect(await d.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), await d.innerText()).toBe(true);
    expect(await contrast(d), await d.innerText()).toBeGreaterThanOrEqual(4.5);
  }
});

test('a foot bar’s key legend stays readable in the light theme', async ({ page }) => {
  await open(page, 900, 600, 'tests/fixtures/catalog/index.html#?c=FootBar&d=actions&still=1&theme=light');
  const cap = page.locator('[data-stub="FootBar"] kbd').first();
  await expect(cap).toBeVisible();
  expect(await contrast(cap)).toBeGreaterThanOrEqual(4.5);
});

test('a think bubble reads on its ground in the light theme', async ({ page }) => {
  await open(page, 900, 600, 'tests/fixtures/catalog/index.html#?c=Bubble&d=think&still=1&theme=light');
  const text = page.getByText('在看提交记录…', { exact: true });
  expect(await contrast(text)).toBeGreaterThanOrEqual(4.5);
});

test('the features canvas legend keeps clear of the zoom bar', async ({ page }) => {
  await open(page, 900, 600, 'main.html#/features?plugins=all&lang=en&still=1');
  const legend = (await page.locator('[data-stub="Canvas"] [data-legend]').boundingBox())!;
  const bar = (await page.locator('[data-stub="Canvas"] [data-stub="CanvasZoomBar"]').boundingBox())!;
  const apart = legend.x + legend.width <= bar.x || bar.y + bar.height <= legend.y || legend.y + legend.height <= bar.y;
  expect(apart).toBe(true);
});
