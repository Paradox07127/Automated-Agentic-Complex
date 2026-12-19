import { expect, test, type Page } from '@playwright/test';

// 动作编排 over the whole window: its keys, canvas dock and inspector stay in sight at every size, a node drag touches only
// that node and its wires, and a clip dragged from the library onto a missing transition fills it.

async function open(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto('main.html#/character?still=1&pane=chain');
  const graph = page.getByRole('group', { name: '动作图' });
  await expect(graph).toBeVisible();
  return graph;
}

for (const [width, height] of [
  [1440, 900],
  [1280, 800],
  [900, 600],
] as const) {
  test(`动作编排 at ${width}×${height} keeps 保存, the zoom bar, the minimap and the inspector in the window`, async ({ page }) => {
    await open(page, width, height);
    for (const el of [
      page.getByRole('button', { name: '保存' }),
      page.getByRole('group', { name: '缩放' }),
      page.locator('[data-stub="CanvasMinimap"]'),
      page.getByRole('complementary', { name: '检视' }),
      page.getByRole('complementary', { name: '片段库' }),
    ]) {
      await expect(el).toBeVisible();
      const box = (await el.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
      expect(box.y + box.height).toBeLessThanOrEqual(height + 1);
    }
    const top = await page.locator('[data-motion-graph] > div').first().evaluate((e) => ({ sw: e.scrollWidth, cw: e.clientWidth }));
    expect(top.sw).toBeLessThanOrEqual(top.cw + 1);
  });
}

test('a node drag rewrites only that node and its wires on each frame', async ({ page }) => {
  const graph = await open(page, 1280, 800);
  const n = graph.locator('[data-node]').nth(2);
  const box = (await n.boundingBox())!;
  await page.evaluate(() => {
    const w = window as unknown as { seen: Set<Element>[]; mo: MutationObserver };
    w.seen = [];
    w.mo = new MutationObserver((list) => w.seen.push(new Set(list.map((m) => m.target as Element))));
    w.mo.observe(document.querySelector('[data-world]')!, { subtree: true, attributes: true, childList: true, characterData: true });
  });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i += 1) {
    await page.mouse.move(box.x + box.width / 2 + i * 8, box.y + box.height / 2 + i * 4);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
  }
  const frames = await page.evaluate(() => {
    const w = window as unknown as { seen: Set<Element>[]; mo: MutationObserver };
    w.mo.disconnect();
    return w.seen.map((s) => [...s].map((e) => e.getAttribute('data-node') ?? e.getAttribute('data-wire') ?? e.getAttribute('data-group') ?? e.tagName));
  });
  await page.mouse.up();
  const id = await n.getAttribute('data-node');
  const most = Math.max(...frames.map((f) => f.length));
  console.log(`drag frames ${frames.length}, most elements touched in one ${most}: ${JSON.stringify(frames.at(-1))}`);
  for (const f of frames) for (const x of f) expect(x === id || x.includes(`${id}:`) || x.includes(`>${id}`) || x.startsWith('f') || x.startsWith('c') || x.startsWith('t') || x.startsWith('b')).toBe(true);
  expect(most).toBeLessThanOrEqual(12);
});

test('a stand-up clip dragged from the library onto the missing transition fills it', async ({ page }) => {
  const graph = await open(page, 1280, 800);
  // 检查 lists it and takes the canvas there.
  await page.getByRole('button', { name: '检查' }).click();
  await page.locator('[data-problem="gap"]').click();
  const gap = graph.locator('[data-shape="gap"]');
  await expect(gap).toHaveAttribute('aria-pressed', 'true');
  await expect(gap).toHaveCount(1);
  // A clip group lists three until a search narrows it.
  await page.getByRole('textbox', { name: '搜索片段或触发' }).fill('stand_up');
  await page.locator('[data-lib-item="stand_up_a"]').dragTo(gap);
  await expect(gap).toHaveCount(0);
  await expect(page.locator('[data-unsaved]')).toContainText('未保存 1 处');
});

for (const [width, height] of [
  [1280, 800],
  [900, 600],
] as const) {
  test(`a picked segment's 单独预览 and 从图里拿掉 stay at the inspector's foot at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto('main.html#/character?still=1&pane=chain&board=1');
    await page.getByRole('group', { name: '动作图' }).getByText('循环', { exact: true }).click();
    const ins = (await page.getByRole('complementary', { name: '检视' }).boundingBox())!;
    for (const name of ['单独预览', '从图里拿掉']) {
      const key = page.getByRole('button', { name });
      await expect(key).toBeVisible();
      const box = (await key.boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(ins.y + ins.height - 12);
      expect(box.y + box.height).toBeGreaterThanOrEqual(ins.y + ins.height - 20);
    }
  });
}

test('the mockup demo opens 动作编排 with three unsaved changes: 保存 and 撤销 work, 重做 has nothing yet', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('main.html#/character?still=1&pane=chain&board=1');
  await expect(page.locator('[data-unsaved]')).toContainText('未保存 3 处');
  await expect(page.getByRole('button', { name: '保存' })).toBeEnabled();
  await expect(page.getByRole('button', { name: '重做' })).toBeDisabled();
  await page.getByRole('button', { name: '撤销' }).click();
  await expect(page.locator('[data-unsaved]')).toContainText('未保存 2 处');
  await expect(page.getByRole('button', { name: '重做' })).toBeEnabled();
});
