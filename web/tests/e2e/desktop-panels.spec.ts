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

test('chip: the tip of all that goes on shows whole within the panel, a line for each thing it tells', async ({ page }) => {
  await open(page, '/chip', { demo: 'chip-run', dock: 'closed', plugins: 'all' });
  await page.locator('[data-item="agent:claude"]').hover();
  const tip = page.getByRole('tooltip');
  await expect(tip.locator('> *')).toHaveCount(12);
  await settle(page);
  const [root, box] = [(await page.locator('[data-surface-root="chip"]').boundingBox())!, (await tip.boundingBox())!];
  expect(box.y).toBeGreaterThanOrEqual(root.y);
  expect(box.y + box.height).toBeLessThanOrEqual(root.y + root.height);
});

test('bubble: its hidden hover row is no region; on hover the whole row is one, flush with the card', async ({ page }) => {
  const sent = await watchOps(page);
  await open(page, '/bubble', { demo: 'thought' });
  const card = page.locator('[data-talk="bubble"]');
  await expect(card).toBeVisible();
  await page.mouse.move(1, 1);
  const last = async () => ((await sent('window.setInteractiveRegions')).at(-1) as Box[] | undefined) ?? [];
  await expect.poll(async () => (await last()).length).toBeGreaterThan(0);
  // Settled after the card's own entry: nothing reaches below it.
  await settle(page);
  const box = (await card.boundingBox())!;
  const bottom = box.y + box.height;
  expect((await last()).filter((r) => r.y + r.height > bottom + 0.5)).toEqual([]);
  await card.hover();
  await expect.poll(async () => (await last()).some((r) => Math.abs(r.y - bottom) < 0.5 && r.height > 8)).toBe(true);
  await page.mouse.move(1, 1);
  await expect.poll(async () => (await last()).filter((r) => r.y + r.height > bottom + 0.5)).toEqual([]);
});

for (const [path, params] of [['/bubble', {}], ['/dock', { dock: 'closed' }]] as const)
  test(`${path.slice(1)}: with nothing to show it reports no region`, async ({ page }) => {
    const sent = await watchOps(page);
    await open(page, path, params);
    await expect.poll(async () => (await sent('window.setInteractiveRegions')).at(-1)).toEqual([]);
  });

for (const lang of ['zh-Hans', 'en', 'ja']) {
  test(`console: the unread count ends before 全部已读 in ${lang}`, async ({ page }) => {
    await open(page, '/console', { lang });
    const banner = page.locator('[data-stub="NewsBanner"]');
    const count = (await banner.getByText(/^1\s\/\s2/).boundingBox())!;
    const readAll = (await banner.locator('button:has(svg)').first().boundingBox())!;
    expect(count.x + count.width).toBeLessThan(readAll.x);
  });
}
