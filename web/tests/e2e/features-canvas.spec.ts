import { expect, test } from '@playwright/test';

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
