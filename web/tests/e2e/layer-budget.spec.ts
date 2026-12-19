import { expect, test } from '@playwright/test';

// GPU memory of the main window follows the number and area of its compositing layers; each page keeps them under a budget.

type Counts = { layers: number; drawing: number; largestPx: number };
type Layer = { drawsContent: boolean; width: number; height: number };

// Upper limits per page at 1280×800 with still=1: total layers, layers that draw content, pixels (width × height) of the largest layer.
const BUDGET: Record<string, Counts> = {
  home: { layers: 245, drawing: 147, largestPx: 4_416_000 },
  overview: { layers: 7, drawing: 4, largestPx: 1_177_600 },
  character: { layers: 38, drawing: 35, largestPx: 1_177_600 },
  chat: { layers: 20, drawing: 15, largestPx: 1_177_600 },
  memory: { layers: 22, drawing: 19, largestPx: 1_177_600 },
  tasks: { layers: 7, drawing: 4, largestPx: 1_177_600 },
  features: { layers: 10, drawing: 5, largestPx: 1_859_136 },
  settings: { layers: 12, drawing: 7, largestPx: 1_798_784 },
  onboarding: { layers: 9, drawing: 5, largestPx: 1_177_600 },
  diag: { layers: 19, drawing: 11, largestPx: 1_205_568 },
};
const DEFAULT_BUDGET: Counts = { layers: 38, drawing: 35, largestPx: 1_859_136 };

test('every page keeps its compositing layers under budget', async ({ page }) => {
  await page.goto('main.html');
  const routes = await page.evaluate(() => window.__EF_ROUTES__ ?? []);
  expect(routes.length).toBeGreaterThan(0);
  test.setTimeout(30_000 * routes.length);
  const over: string[] = [];
  for (const { id, path } of routes) {
    await page.goto('about:blank');
    await page.goto(`main.html#${path}?still=1`);
    await expect(page.locator(`main[data-route-id='${id}']`)).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.waitForTimeout(1500);
    const cdp = await page.context().newCDPSession(page);
    let layers: Layer[] | undefined;
    cdp.on('LayerTree.layerTreeDidChange', (e) => {
      if (e.layers) layers = e.layers;
    });
    await cdp.send('LayerTree.enable');
    // The tree is reported on the next commit; an unused custom property forces one without touching layout.
    await page.evaluate(() => document.documentElement.style.setProperty('--ef-layer-probe', '1'));
    await expect.poll(() => layers !== undefined, { message: `${id}: layer tree reported` }).toBe(true);
    await page.waitForTimeout(300);
    await cdp.detach();
    const all = layers ?? [];
    const counts: Counts = {
      layers: all.length,
      drawing: all.filter((l) => l.drawsContent).length,
      largestPx: Math.max(0, ...all.map((l) => l.width * l.height)),
    };
    const budget = BUDGET[id] ?? DEFAULT_BUDGET;
    for (const key of ['layers', 'drawing', 'largestPx'] as const)
      if (counts[key] > budget[key]) over.push(`${id}: ${key} ${counts[key]} > ${budget[key]}`);
  }
  expect(over).toEqual([]);
});
