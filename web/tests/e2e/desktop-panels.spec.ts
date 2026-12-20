import { expect, test, type Page } from '@playwright/test';
import { settle } from './shots.ts';

// stack.html serves the desktop panels by hash path; each tells native its regions and content size.

type Op = { op: string; arg: unknown };
type Box = { x: number; y: number; width: number; height: number; drag?: boolean };

/** Records what the page tells the fake bridge's native side. */
async function watchOps(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __ops: Op[] };
    w.__ops = [];
    window.addEventListener('agentic-complex-fake-op', (e) => w.__ops.push((e as CustomEvent<Op>).detail));
  });
  return async (op: string) => {
    const ops = await page.evaluate(() => (window as unknown as { __ops: Op[] }).__ops);
    return ops.filter((o) => o.op === op).map((o) => o.arg);
  };
}

async function open(page: Page, path: string, params: Record<string, string>) {
  await page.goto('about:blank');
  await page.goto(`stack.html#${path}?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

for (const [path, params] of [['/bubble', { demo: 'thought' }], ['/dock', {}], ['/chip', { demo: 'chip-run', dock: 'closed' }]] as const) {
  const name = path.slice(1);
  test(`${name}: reports its regions and its content size`, async ({ page }) => {
    const sent = await watchOps(page);
    await open(page, path, params);
    const root = page.locator(`[data-surface-root="${name}"]`);
    await expect(root).toBeAttached();
    await expect.poll(async () => ((await sent('window.setInteractiveRegions')).at(-1) as Box[] | undefined)?.length ?? 0).toBeGreaterThan(0);

    // The page reports a size only once it moves by 2 px or more.
    const box = await root.boundingBox();
    await expect
      .poll(async () => {
        const s = (await sent('window.setContentSize')).at(-1) as { width: number; height: number } | undefined;
        return !!s && !!box && Math.abs(s.width - box.width) < 2 && Math.abs(s.height - box.height) < 2;
      })
      .toBe(true);
  });
}

test('bubble: its hidden hover row is no region; on hover the whole row is one, flush with the card', async ({ page }) => {
  const sent = await watchOps(page);
  await open(page, '/bubble', { demo: 'thought' });
  const card = page.locator('[data-bubble]');
  await expect(card).toBeVisible();
  await page.mouse.move(1, 1);
  const last = async () => ((await sent('window.setInteractiveRegions')).at(-1) as Box[] | undefined) ?? [];
  await expect.poll(async () => (await last()).length).toBeGreaterThan(0);
  const box = (await card.boundingBox())!;
  const bottom = box.y + box.height;
  // Settled after the card's own entry: nothing reaches below it.
  await settle(page);
  expect((await last()).filter((r) => r.y + r.height > bottom + 0.5)).toEqual([]);
  await card.hover();
  await expect.poll(async () => (await last()).some((r) => Math.abs(r.y - bottom) < 0.5 && r.height > 8)).toBe(true);
  await page.mouse.move(1, 1);
  await expect.poll(async () => (await last()).filter((r) => r.y + r.height > bottom + 0.5)).toEqual([]);
});

test('bubble: with nothing to say it shows nothing and reports no region', async ({ page }) => {
  const sent = await watchOps(page);
  await open(page, '/bubble', {});
  await expect(page.locator('[data-surface-root="bubble"]')).toBeAttached();
  await expect.poll(async () => (await sent('window.setInteractiveRegions')).at(-1)).toEqual([]);
  await expect(page.locator('[data-bubble]')).toHaveCount(0);
});

test('dock: closed by native, it shows nothing and reports no region', async ({ page }) => {
  const sent = await watchOps(page);
  await open(page, '/dock', { dock: 'closed' });
  await expect(page.locator('[data-surface-root="dock"]')).toBeAttached();
  await expect.poll(async () => (await sent('window.setInteractiveRegions')).at(-1)).toEqual([]);
  await expect(page.locator('[data-stub="OptionStack"]')).toHaveCount(0);
});

test('dock (split): a column at each end of the panel, each a region, the middle none', async ({ page }) => {
  const sent = await watchOps(page);
  await page.setViewportSize({ width: 600, height: 200 });
  await open(page, '/dock', { dock: 'split' });
  const cols = page.locator('[data-surface-root="dock"] [data-region]');
  await expect(cols).toHaveCount(2);
  const [left, right] = [(await cols.nth(0).boundingBox())!, (await cols.nth(1).boundingBox())!];
  expect(left.x).toBeLessThan(right.x);
  await expect.poll(async () => ((await sent('window.setInteractiveRegions')).at(-1) as Box[] | undefined)?.length ?? 0).toBe(2);
});
