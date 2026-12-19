import { expect, test } from '@playwright/test';

// 功能's canvas (fake bridge): 自定义插件 shows only once the user has a plug-in of their own (importing one has no backend yet).

test('自定义插件 is not on the canvas while the user has no plug-in of their own', async ({ page }) => {
  await page.goto('main.html#/features?plugins=all&still=1');
  await expect(page.locator('[data-world] [data-group]').first()).toBeVisible();
  await expect(page.locator('[data-world] [data-group="custom"]')).toHaveCount(0);
  await expect(page.getByText('自定义插件')).toHaveCount(0);
});

for (const [w, h] of [[900, 600], [1280, 800]] as const) {
  test(`${w}×${h}: the first view holds every section with its title`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto('main.html#/features?plugins=all&still=1');
    const canvas = page.locator('[data-stub="Canvas"]');
    await expect(page.locator('[data-world] [data-group]').first()).toBeVisible();
    const box = (await canvas.boundingBox())!;
    const frames = await page.locator('[data-world] [data-group]').evaluateAll((els) => els.map((e) => [e.getAttribute('data-group'), e.getBoundingClientRect().toJSON()] as const));
    expect(frames.length).toBe(5);
    for (const [id, r] of frames) {
      expect.soft(r.left, `${id} left`).toBeGreaterThanOrEqual(box.x);
      expect.soft(r.top, `${id} top`).toBeGreaterThanOrEqual(box.y);
      expect.soft(r.right, `${id} right`).toBeLessThanOrEqual(box.x + box.width);
      expect.soft(r.bottom, `${id} bottom`).toBeLessThanOrEqual(box.y + box.height);
    }
  });
}

test('the canvas hint keeps the board gap right of the legend capsule', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('main.html#/features?plugins=all&still=1&item=plugins.computer_use');
  const legend = (await page.locator('[data-legend]').boundingBox())!;
  const hint = (await page.getByText('拖节点换位置', { exact: false }).boundingBox())!;
  expect(hint.x - (legend.x + legend.width)).toBeGreaterThanOrEqual(34);
});

test('a picked node keeps its own wires bright and dims the rest', async ({ page }) => {
  await page.goto('main.html#/features?plugins=all&still=1');
  await page.locator('[data-node="screen_awareness"]').click();
  const hot = page.locator('[data-world] path[data-wire][data-hot]');
  await expect(hot).not.toHaveCount(0);
  const cold = page.locator('[data-world] path[data-wire]:not([data-hot], [data-hit])').first();
  const opacity = (e: Element) => Number(getComputedStyle(e).opacity);
  expect(await cold.evaluate(opacity)).toBeLessThan(await hot.first().evaluate(opacity));
});

test('a switch the detail column stretches keeps its knob on the chosen half', async ({ page }) => {
  await page.goto('main.html#/features?plugins=all&still=1');
  await page.locator('[data-node="screen_awareness"]').click();
  const switches = page.locator('aside [role="switch"], [role="complementary"] [role="switch"]');
  await expect(switches.first()).toBeVisible();
  const halves = await switches.evaluateAll((els) =>
    els.map((sw) => {
      const r = sw.getBoundingClientRect();
      const k = sw.querySelector('[data-part="knob"]')!.getBoundingClientRect();
      const mid = r.left + r.width / 2;
      return { on: sw.getAttribute('aria-checked') === 'true', left: k.left, right: k.right, mid };
    }),
  );
  expect(halves.some((h) => !h.on)).toBe(true);
  for (const h of halves) {
    // The knob covers exactly one half: 开 (left) when on, 关 (right) when off.
    if (h.on) expect(h.right).toBeLessThanOrEqual(h.mid + 1);
    else expect(h.left).toBeGreaterThanOrEqual(h.mid - 1);
  }
});
