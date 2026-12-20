import { expect, test } from '@playwright/test';

test('the voice card keeps every element inside the detail column at its narrowest width', async ({ page }) => {
  // 1280 wide: the column at its 460 px floor.
  for (const demo of ['voice-breeze', 'voice-breeze-api']) {
    await page.goto(`main.html#/features?demo=${demo}&item=svc_tts&still=1`);
    const side = page.locator('[data-guide="features-detail"]');
    await expect(side.locator('[data-row="svc_tts"]')).toBeVisible();
    const out = await side.evaluate((root) => {
      const edge = root.getBoundingClientRect().right;
      return {
        width: root.getBoundingClientRect().width,
        past: [...root.querySelectorAll('*')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && r.right > edge + 0.5;
          })
          .map((el) => `${el.tagName.toLowerCase()} ${(el.textContent ?? '').trim().slice(0, 20)} +${Math.round(el.getBoundingClientRect().right - edge)}`),
      };
    });
    expect(out.width, demo).toBeGreaterThanOrEqual(460);
    expect(out.past, demo).toEqual([]);
  }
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
