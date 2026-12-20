import { expect, test } from '@playwright/test';

// The card table's choice panels (`stack.html#/cards`) as the stylesheet lays them out.

// The game's art never ships in the repo: game-ui/ answers with an empty description and a 1 x 1 transparent picture.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
test.beforeEach(async ({ page }) => {
  await page.route('**/game-ui/**', (route) =>
    route.request().url().endsWith('.json')
      ? route.fulfill({ contentType: 'application/json', body: '{}' })
      : route.fulfill({ contentType: 'image/png', body: PIXEL }),
  );
});

test('a card pack\'s 放弃 stays clear of 确认选择, and a click on 确认选择 reaches it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('about:blank');
  await page.goto('stack.html#/cards?demo=pack&still=1');
  const dialog = page.getByRole('dialog', { name: '卡包' });
  const skip = dialog.getByRole('button', { name: '放弃' });
  const confirm = dialog.getByRole('button', { name: '确认选择' });
  await expect(confirm).toBeVisible();
  const a = (await skip.boundingBox())!;
  const b = (await confirm.boundingBox())!;
  const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  expect(apart, JSON.stringify({ skip: a, confirm: b })).toBe(true);
  const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest('button')?.textContent ?? null, [b.x + b.width / 2, b.y + b.height / 2]);
  expect(hit).toBe('确认选择');
});
