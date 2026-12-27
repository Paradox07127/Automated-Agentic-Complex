import { expect, test, type Page } from '@playwright/test';
import { T2 } from '../../src/mock/fixtures/ids';

// Key hints show only while ⌘ or Ctrl is held; the shortcut list in Settings and the manual are content, not hints.

const hints = (page: Page) =>
  page.locator('kbd').evaluateAll((els) => els.filter((el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true })).map((el) => el.textContent));

for (const [name, url, ready] of [
  ['the home page', 'main.html#/overview?plugins=all', 'main[data-route-id="overview"]'],
  ['an approval card', `main.html#/tasks?plugins=all&sel=${encodeURIComponent(T2)}`, '[data-stub="ApprovalCard"]'],
  ['the photo bar', 'stack.html#/photo?', '[data-stub="Btn"]'],
  ['the camera panel', 'stack.html#/camera?', '[data-stub="Btn"]'],
  ['the size panel', 'stack.html#/resize?', '[data-stub="Btn"]'],
] as const)
  test(`${name} shows no key hint`, async ({ page }) => {
    await page.goto(`${url}&still=1`);
    await expect(page.locator(ready).first()).toBeVisible();
    expect(await hints(page)).toEqual([]);
  });

test('the tasks page and ⌘K show their keys only while ⌘ or Ctrl is held', async ({ page }) => {
  await page.goto('main.html#/tasks?plugins=all&still=1');
  await expect(page.locator('[data-tasks-bar]')).toBeVisible();
  expect(await hints(page)).toEqual([]);
  await page.keyboard.down('Control');
  await expect.poll(() => hints(page)).toContain('F');
  await page.keyboard.up('Control');
  await expect.poll(() => hints(page)).toEqual([]);

  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.locator('#ef-cmd-list [role="option"]').first()).toBeVisible();
  await expect.poll(() => hints(page)).toEqual([]);
});
