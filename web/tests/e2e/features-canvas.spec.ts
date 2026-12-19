import { expect, test } from '@playwright/test';

// 功能's canvas (fake bridge): 自定义插件 with no plug-in of the user's own says so in its frame and takes no focus.

test('自定义插件 with nothing in it shows one sentence that takes no focus', async ({ page }) => {
  await page.goto('main.html#/features?plugins=all&still=1');
  await expect(page.getByText('还没有自己加的插件')).toBeVisible();
  const focused = await page.locator('[data-node="custom-empty"]').evaluate((el: HTMLElement) => {
    el.focus();
    return document.activeElement === el;
  });
  expect(focused).toBe(false);
});
