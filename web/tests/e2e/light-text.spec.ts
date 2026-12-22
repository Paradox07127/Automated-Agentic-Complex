import { expect, test, type Page } from '@playwright/test';

// White or acid text written for a dark ground vanishes in the light theme, and so does ink on a panel that stays dark in it. Each visible text's
// colour is held against the most common colour behind it.
const PAGES = [
  'chat',
  'memory',
  'memory?view=projects',
  'memory?view=activity',
  'memory?view=pipeline',
  'tasks',
  'tasks?tab=sched',
  'overview',
  'features?view=list',
  'settings',
  'settings?group=kernel',
  'settings?group=privacy',
  'character?pane=motion',
  'character?pane=voice',
  'character?pane=mmd',
  'diag',
  'diag?tab=flow',
  'diag?tab=turns',
  'diag?tab=lanes',
  'diag?tab=logs',
];

/** Each visible text on the page with its contrast against the most common colour behind it; `scope` marks the texts inside it. */
async function contrasts(page: Page, at: string, scope = ':root') {
  await page.goto('about:blank');
  await page.goto(`main.html#/${at}${at.includes('?') ? '&' : '?'}plugins=all&still=1&theme=light`);
  await page.locator('main [data-shell="content"] > *').first().waitFor();
  await page.waitForTimeout(800);
  const texts = await page.evaluate((scope) => {
    const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const out: { text: string; box: [number, number, number, number]; ink: number[]; inScope: boolean }[] = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode;
      const el = node.parentElement!;
      const text = node.textContent!.trim();
      const range = document.createRange();
      range.selectNodeContents(node);
      const b = range.getBoundingClientRect();
      const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      if (!text || b.width < 6 || b.x < 0 || b.y < 0 || b.right > innerWidth || b.bottom > innerHeight) continue;
      if (!top || !(el.contains(top) || top.contains(el)) || el.closest('[aria-hidden="true"], table')) continue;
      let alpha = 1;
      for (let e: Element | null = el; e; e = e.parentElement) alpha *= Number(getComputedStyle(e).opacity);
      // Shown on hover only.
      if (alpha < 0.05) continue;
      probe.clearRect(0, 0, 1, 1);
      probe.fillStyle = getComputedStyle(el).color;
      probe.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, bl = 0, a = 0] = probe.getImageData(0, 0, 1, 1).data;
      out.push({ text: text.slice(0, 20), box: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)], ink: [r, g, bl, (a / 255) * alpha], inScope: !!el.closest(scope) });
    }
    return out;
  }, scope);
  await page.addStyleTag({ content: '*, *::before, *::after { color: transparent !important; transition: none !important }' });
  const shot = (await page.screenshot()).toString('base64');
  return page.evaluate(
    async ({ shot, texts }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${shot}`;
      await img.decode();
      const g = new OffscreenCanvas(img.width, img.height).getContext('2d')!;
      g.drawImage(img, 0, 0);
      const lum = (c: number[]) => {
        const [r = 0, gr = 0, b = 0] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * gr + 0.0722 * b;
      };
      return texts.map(({ text, box, ink, inScope }) => {
        const px = g.getImageData(...box).data;
        const seen = new Map<string, number>();
        for (let i = 0; i < px.length; i += 4) {
          const k = `${px[i]! & ~3},${px[i + 1]! & ~3},${px[i + 2]! & ~3}`;
          seen.set(k, (seen.get(k) ?? 0) + 1);
        }
        const ground = [...seen].sort((a, b) => b[1] - a[1])[0]![0].split(',').map(Number);
        const fg = ground.map((v, i) => ink[i]! * ink[3]! + v * (1 - ink[3]!));
        const [hi, lo] = [lum(fg), lum(ground)].sort((a, b) => b - a) as [number, number];
        return { text, ratio: (hi + 0.05) / (lo + 0.05), inScope };
      });
    },
    { shot, texts },
  );
}

test('no text melts into its ground in the light theme', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1200, height: 800 });
  const lost: string[] = [];
  for (const at of PAGES) {
    const texts = await contrasts(page, at);
    expect(texts.length, at).toBeGreaterThan(8);
    lost.push(...new Set(texts.filter((x) => x.ratio < 1.3).map((x) => `${at}: ${x.text} (${x.ratio.toFixed(2)})`)));
  }
  expect(lost).toEqual([]);
});

// The light task page is a paper ground holding opaque plates: dark rows that carry dark-theme ink, white question cards and a white delivery strip.
// Every text on a plate reads at 4.5:1.
test('the light task page sets its rows and cards as plates on a paper ground', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  // The delivery strip is the last part of its section, under the label.
  const texts = await contrasts(page, 'tasks', '[data-stub="Row"], [data-depth], [data-g="body"] section[aria-label] > div:last-child');
  const plated = texts.filter((x) => x.inScope);
  expect(plated.length).toBeGreaterThan(12);
  expect(plated.filter((x) => x.ratio < 4.5).map((x) => `${x.text} (${x.ratio.toFixed(2)})`)).toEqual([]);
  const resting = page.locator('[data-page="tasks"] [data-stub="Row"][aria-pressed="false"]');
  expect(await resting.count()).toBeGreaterThan(3);
  expect(await resting.evaluateAll((els) => els.map((e) => e.closest('[data-theme]')!.getAttribute('data-theme')))).not.toContain('light');
  await expect(page.locator('[data-page="tasks"] [data-stub="Ground"][data-tone="paper"]')).toBeVisible();
});

// The light chat page is a light frost holding deep topic plates that carry dark-theme ink; the open topic is the white plate, the dialog a light
// grey panel. Every text in the topic column and the dialog reads at 4.5:1.
test('the light chat page sets its topics as plates on a light frost', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const texts = await contrasts(page, 'chat', '[data-g="list"], [data-g="dialog"]');
  const shown = texts.filter((x) => x.inScope);
  expect(shown.length).toBeGreaterThan(12);
  expect(shown.filter((x) => x.ratio < 4.5).map((x) => `${x.text} (${x.ratio.toFixed(2)})`)).toEqual([]);
  const resting = page.locator('[data-page="chat"] [data-stub="TopicCell"]:not([data-selected])');
  expect(await resting.count()).toBeGreaterThan(3);
  expect(await resting.evaluateAll((els) => els.map((e) => e.closest('[data-theme]')!.getAttribute('data-theme')))).not.toContain('light');
  const open = page.locator('[data-page="chat"] [data-stub="TopicCell"][data-selected]');
  expect(await open.evaluate((e) => e.closest('[data-theme]')!.getAttribute('data-theme'))).toBe('light');
  // The ground in the gap between the column and the dialog: the frost's mid grey, not the shell's near-white base.
  const list = (await page.locator('[data-g="list"]').boundingBox())!;
  const dot = (await page.screenshot({ clip: { x: list.x + list.width + 12, y: list.y + list.height / 2, width: 1, height: 1 } })).toString('base64');
  const px = await page.evaluate(async (dot) => {
    const img = new Image();
    img.src = `data:image/png;base64,${dot}`;
    await img.decode();
    const g = new OffscreenCanvas(1, 1).getContext('2d')!;
    g.drawImage(img, 0, 0);
    return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3);
  }, dot);
  expect(Math.max(...px)).toBeLessThan(0xe0);
});

test('the light settings and feature list lie on the light frost', async ({ page }) => {
  // Taller than the catalog's 800 px ground stage, which a demo page must not take on.
  await page.setViewportSize({ width: 1200, height: 1100 });
  for (const at of ['settings', 'features?view=list', 'settings?demo=kernel']) {
    await page.goto('about:blank');
    await page.goto(`main.html#/${at}${at.includes('?') ? '&' : '?'}plugins=all&still=1&theme=light`);
    const ground = page.locator('[data-stub="Ground"][data-tone="frost"]');
    await expect(ground, at).toBeVisible();
    const [box, frost] = await ground.evaluate((e) => [e.getBoundingClientRect().height, e.parentElement!.getBoundingClientRect().height]);
    expect(box, at).toBe(frost);
  }
});
