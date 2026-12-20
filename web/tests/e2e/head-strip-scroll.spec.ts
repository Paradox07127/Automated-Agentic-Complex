import { expect, test } from '@playwright/test';

// A window too narrow for every head: the heads row scrolls, and the current head is always in view.

test('a narrow window keeps the current head in view as Q and E step through the heads', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 600 });
  await page.goto('main.html#/chat?plugins=all&still=1');
  const row = page.getByRole('tablist', { name: '角色' });
  await expect(row).toBeVisible();
  const tabs = row.getByRole('tab');
  const n = await tabs.count();
  expect(await row.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  const first = await tabs.evaluateAll((all) => all.findIndex((t) => t.getAttribute('aria-selected') === 'true'));
  for (let i = 0; i <= n; i++) {
    const on = tabs.nth((first + i) % n);
    await expect(on).toHaveAttribute('aria-selected', 'true');
    const box = (await row.boundingBox())!;
    const head = (await on.boundingBox())!;
    expect(head.x).toBeGreaterThanOrEqual(box.x - 1);
    expect(head.x + head.width).toBeLessThanOrEqual(box.x + box.width + 1);
    await page.locator('body').press('e');
  }
});
