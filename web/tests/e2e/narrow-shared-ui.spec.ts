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

test('a dialog’s alarm line reads on its red band', async ({ page }) => {
  await open(page, 900, 600, 'tests/fixtures/catalog/index.html#?c=Dialog&d=alarm&still=1');
  const alarm = page.locator('[data-part="alarm"]');
  await expect(alarm).toBeVisible();
  expect(await contrast(alarm)).toBeGreaterThanOrEqual(4.5);
});

for (const theme of ['dark', 'light'] as const) {
  test(`a dark row’s line, label and section read on its plate, picked or not, in ${theme}`, async ({ page }) => {
    for (const d of ['kit', 'selected', 'voice', 'voice-on', 'motion-on']) {
      await open(page, 900, 600, `tests/fixtures/catalog/index.html#?c=DarkRow&d=${d}&still=1&theme=${theme}`);
      const parts = page.locator('[data-stub="DarkRow"] :is([class*="_sub_"], [class*="_label_"], [class*="_meta_"])');
      await expect(parts.first()).toBeVisible();
      for (const p of await parts.all()) expect(await contrast(p), `${d}: ${await p.innerText()}`).toBeGreaterThanOrEqual(4.5);
    }
  });
}

test('the features canvas legend keeps clear of the zoom bar', async ({ page }) => {
  await open(page, 900, 600, 'main.html#/features?plugins=all&lang=en&still=1');
  const legend = (await page.locator('[data-stub="Canvas"] [data-legend]').boundingBox())!;
  const bar = (await page.locator('[data-stub="Canvas"] [data-stub="CanvasZoomBar"]').boundingBox())!;
  const apart = legend.x + legend.width <= bar.x || bar.y + bar.height <= legend.y || legend.y + legend.height <= bar.y;
  expect(apart).toBe(true);
});

for (const lang of ['en', 'ja']) {
  test(`the turn list's result filter shows each choice and its count in full in ${lang}`, async ({ page }) => {
    await open(page, 900, 600, `main.html#/diag?plugins=all&tab=turns&lang=${lang}&still=1`);
    const opts = page.locator('[data-stub="GameSeg"] [role="radio"]');
    await expect(opts).toHaveCount(4);
    for (const o of await opts.all()) {
      // The label is centred, so a cut shows on both sides and only the text's own width tells.
      const fit = await o.evaluate((e) => {
        const r = document.createRange();
        r.selectNodeContents([...e.childNodes].find((n) => n.nodeType === Node.TEXT_NODE)!);
        return r.getBoundingClientRect().width <= e.clientWidth;
      });
      expect(fit, await o.innerText()).toBe(true);
    }
  });

  for (const item of ['screen_awareness', 'light_ai']) {
    test(`a feature's settings rows keep their titles readable beside a wide switch in ${lang} (${item})`, async ({ page }) => {
      await open(page, 900, 600, `main.html#/features?plugins=all&item=plugins.${item}&lang=${lang}&still=1`);
      const titles = page.locator('[data-stub="SRow"][data-compact] [id$="-title"]');
      await expect(titles.first()).toBeAttached();
      for (const t of await titles.all()) expect(await t.evaluate((e) => e.clientWidth > 0 && e.scrollWidth <= e.clientWidth + 1), await t.innerText()).toBe(true);
    });
  }
}

for (const theme of ['dark', 'light'] as const) {
  test(`the overview's day pager reads on the page head in ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await open(page, 900, 600, 'main.html#/overview?plugins=all&lang=en&still=1');
    expect(await contrast(page.locator('b[data-date]'))).toBeGreaterThanOrEqual(4.5);
    expect(await contrast(page.locator('b[data-date] + [data-fold]'))).toBeGreaterThanOrEqual(4.5);
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`the command palette's hints and key legend read on their rows in ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await open(page, 900, 600, 'main.html#/overview?plugins=all&lang=en&still=1');
    await page.keyboard.press('ControlOrMeta+k');
    const hint = page.locator('#ef-cmd-list [role="option"]:not([aria-selected="true"]) [class*="hint"]').first();
    await expect(hint).toBeVisible();
    expect(await contrast(hint), await hint.innerText()).toBeGreaterThanOrEqual(4.5);
    const legend = page.getByRole('dialog').locator('[data-stub="FootBar"] [class*="item"]').first();
    expect(await contrast(legend), await legend.innerText()).toBeGreaterThanOrEqual(4.5);
  });
}
