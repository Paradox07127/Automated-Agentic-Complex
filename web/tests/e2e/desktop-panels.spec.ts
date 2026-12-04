import { expect, test, type Page } from '@playwright/test';

// stack.html serves the desktop panels by hash path; each tells native its regions and content size.

type Op = { op: string; arg: unknown };
type Box = { x: number; y: number; width: number; height: number; drag?: boolean };

/** Records what the page tells the fake bridge's native side. */
async function watchOps(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __ops: Op[] };
    w.__ops = [];
    window.addEventListener('endfield-fake-op', (e) => w.__ops.push((e as CustomEvent<Op>).detail));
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

test('cmd opens the layer the command names and nothing before it', async ({ page }) => {
  await open(page, '/cmd', { mode: 'ring' });
  const root = page.locator('[data-surface-root="cmd"]');
  await expect(root).toHaveAttribute('data-mode', 'ring');
  await expect(root.locator('[data-slot]')).toHaveCount(1);
  await expect(root.locator('[data-slot="ring"]')).toBeVisible();
});

test('cmd: 快速输入 opens in the bubble, so an input open leaves the cmd page empty', async ({ page }) => {
  const sent = await watchOps(page);
  await open(page, '/cmd', { mode: 'input' });
  const root = page.locator('[data-surface-root="cmd"]');
  await expect(root).toHaveAttribute('data-mode', 'input');
  await expect(root.locator('[data-slot]')).toHaveCount(0);
  await expect.poll(async () => (await sent('window.setInteractiveRegions')).at(-1)).toEqual([]);
});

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

test('chip: her face over the marks in a column at the panel\'s centre, each mark a region, tips away from her', async ({ page }) => {
  const sent = await watchOps(page);
  await open(page, '/chip', { demo: 'busy' });
  const root = page.locator('[data-surface-root="chip"]');
  const face = root.locator('[data-item="mood"]');
  await expect(face).toBeVisible();
  await expect(root.locator('[data-item]')).toHaveCount(2);
  await expect(root.locator('[data-item="working"]')).toBeVisible();
  const panel = (await root.boundingBox())!;
  const box = (await face.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - (panel.x + panel.width / 2))).toBeLessThan(1);
  // Each mark clicks; the whole column drags the panel.
  const regions = async () => ((await sent('window.setInteractiveRegions')).at(-1) as Box[] | undefined) ?? [];
  await expect.poll(async () => (await regions()).filter((r) => !r.drag).length).toBe(2);
  expect((await regions()).filter((r) => r.drag).length).toBe(1);
  // She stands to the panel's right in the fake, so the tip opens on the left.
  await face.hover();
  const tip = (await root.getByRole('tooltip').boundingBox())!;
  expect(tip.x + tip.width).toBeLessThanOrEqual(box.x);
  await expect(root.getByRole('tooltip')).toHaveText('在处理任务：正在执行 swift test');
});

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
  await page.evaluate(() => new Promise((r) => setTimeout(r, 400)));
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
  await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  expect((await sent('window.setInteractiveRegions')).at(-1) ?? []).toEqual([]);
  await expect(page.locator('[data-bubble]')).toHaveCount(0);
});

test('dock: closed by native, it shows nothing and reports no region', async ({ page }) => {
  const sent = await watchOps(page);
  await open(page, '/dock', { dock: 'closed' });
  await expect(page.locator('[data-surface-root="dock"]')).toBeAttached();
  await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  expect((await sent('window.setInteractiveRegions')).at(-1) ?? []).toEqual([]);
  await expect(page.locator('[data-stub="OptionStack"]')).toHaveCount(0);
});

for (const side of ['right', 'left'] as const)
  test(`dock (${side}): the rows share one width, at least 204, and the longest name ends before the fade`, async ({ page }) => {
    await open(page, '/dock', { dock: side });
    const rows = page.locator('[data-stub="OptionStack"] button');
    await expect(rows).toHaveCount(4);
    const { widths, longest } = await rows.evaluateAll((els, left) => {
      // Mirrored on the left: the name sits at the row's left end.
      const reach = (el: Element) => {
        const row = el.getBoundingClientRect(), name = el.lastElementChild!.getBoundingClientRect();
        return left ? row.right - name.left : name.right - row.left;
      };
      return { widths: els.map((el) => Math.round(el.getBoundingClientRect().width)), longest: Math.max(...els.map(reach)) };
    }, side === 'left');
    expect(new Set(widths).size).toBe(1);
    expect(widths[0]).toBeGreaterThanOrEqual(204);
    // The plate's last 72 px fade out.
    expect(widths[0]! - longest).toBeGreaterThanOrEqual(72);
  });

test('dock (split): a column at each end of the panel, each a region, the middle none', async ({ page }) => {
  const sent = await watchOps(page);
  await page.setViewportSize({ width: 600, height: 200 });
  await open(page, '/dock', { dock: 'split' });
  const cols = page.locator('[data-surface-root="dock"] [data-region]');
  await expect(cols).toHaveCount(2);
  const [left, right] = [(await cols.nth(0).boundingBox())!, (await cols.nth(1).boundingBox())!];
  expect(left.x).toBeLessThan(right.x);
  // Each column 16 px in from its end of the window.
  expect(Math.abs(right.x + right.width - (600 - 16))).toBeLessThan(1);
  await expect.poll(async () => ((await sent('window.setInteractiveRegions')).at(-1) as Box[] | undefined)?.length ?? 0).toBe(2);
});

test('console reports a new content size when it opens', async ({ page }) => {
  const sent = await watchOps(page);
  await open(page, '/console', {});
  await expect(page.locator('[data-slot="console"]')).toBeVisible();
  await expect.poll(async () => ((await sent('window.setContentSize')).at(-1) as { width: number } | undefined)?.width ?? 0).toBeGreaterThan(300);
});
