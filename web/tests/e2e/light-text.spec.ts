import { expect, test, type Page } from '@playwright/test';

const PAGES = [
  'chat',
  'memory',
  'memory?view=projects',
  'memory?view=activity',
  'tasks',
  'tasks?tab=sched',
  'overview',
  'features',
  'settings',
  'settings?group=kernel',
  'settings?group=privacy',
  'character?pane=motion',
  'character?pane=voice',
  'character?pane=mmd',
  'character?pane=mocap',
  'diag',
  'diag?plugins=all&item=agentd',
  'diag?tab=usage',
  'diag?tab=errors',
  'diag?tab=turns',
  'diag?tab=logs',
];

/** Each visible text on the page with its contrast against the most common colour behind it. */
async function contrasts(page: Page) {
  const texts = await page.evaluate(() => {
    const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const out: { text: string; box: [number, number, number, number]; ink: number[] }[] = [];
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
      out.push({ text: text.slice(0, 20), box: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)], ink: [r, g, bl, (a / 255) * alpha] });
    }
    return out;
  });
  const bare = await page.addStyleTag({ content: '*, *::before, *::after { color: transparent !important; transition: none !important }' });
  const shot = (await page.screenshot()).toString('base64');
  await bare.evaluate((style) => (style as Element).remove());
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
      return texts.map(({ text, box, ink }) => {
        const px = g.getImageData(...box).data;
        const seen = new Map<string, number>();
        for (let i = 0; i < px.length; i += 4) {
          const k = `${px[i]! & ~3},${px[i + 1]! & ~3},${px[i + 2]! & ~3}`;
          seen.set(k, (seen.get(k) ?? 0) + 1);
        }
        const ground = [...seen].sort((a, b) => b[1] - a[1])[0]![0].split(',').map(Number);
        const fg = ground.map((v, i) => ink[i]! * ink[3]! + v * (1 - ink[3]!));
        const [hi, lo] = [lum(fg), lum(ground)].sort((a, b) => b - a) as [number, number];
        return { text, ratio: (hi + 0.05) / (lo + 0.05) };
      });
    },
    { shot, texts },
  );
}

// One test for each page, so that they run side by side.
for (const at of PAGES) {
  test(`no text melts into its ground in the light theme: ${at}`, async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto(`main.html#/${at}${at.includes('?') ? '&' : '?'}plugins=all&still=1&theme=light`);
    await page.locator('main [data-shell="content"] > *').first().waitFor();
    await page.waitForTimeout(800);
    const texts = await contrasts(page);
    expect(texts.length).toBeGreaterThan(8);
    // A list fades out at its edges: a text there counts by its place in the other scroll positions.
    for (const part of [0.5, 1]) {
      await page.evaluate((part) => document.querySelectorAll('*').forEach((e) => e.scrollTo({ top: (e.scrollHeight - e.clientHeight) * part, behavior: 'instant' })), part);
      await page.waitForTimeout(200);
      texts.push(...(await contrasts(page)));
    }
    const best = new Map<string, number>();
    for (const x of texts) best.set(x.text, Math.max(x.ratio, best.get(x.text) ?? 0));
    expect([...best].filter(([, ratio]) => ratio < 1.3).map(([text, ratio]) => `${text} (${ratio.toFixed(2)})`)).toEqual([]);
  });
}

test('the stage behind a dance stays out from under the words beside her in the light theme', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto('main.html#/character?pane=mmd&plugins=all&still=1&theme=light');
  await page.getByRole('button', { name: '导入 MMD' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '导入', exact: true }).click();
  await expect(page.locator('[data-dance="mmd_dance_1"]')).toBeVisible();
  // The shell draws a dance's stage over the whole of this layer.
  await page.addStyleTag({ content: '[data-preview-layer] { background: #202020 }' });
  await page.waitForTimeout(500);
  const texts = (await contrasts(page)).filter(({ text }) => ['收藏', '全部', '舞蹈'].includes(text));
  expect(texts.map(({ text }) => text)).toEqual(expect.arrayContaining(['收藏', '全部']));
  expect(texts.filter(({ ratio }) => ratio < 3)).toEqual([]);
});
