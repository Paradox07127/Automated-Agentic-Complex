import { expect, test } from '@playwright/test';

// Chat keeps one centered transcript and the topic column.

test('1440: the centered composer stays at the bottom', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('main.html#/chat?plugins=all&still=1');
  const thread = page.getByRole('region', { name: '消息' });
  const pane = (await thread.boundingBox())!;
  const input = (await thread.locator('[data-g="composer"] > *').first().boundingBox())!;
  expect(Math.abs(input.x + input.width / 2 - pane.x - pane.width / 2)).toBeLessThanOrEqual(8);
  expect(input.y).toBeGreaterThan(pane.y + pane.height / 2);
});

