import { expect, test, type Page } from '@playwright/test';
import { collectErrors, settle } from './shots.ts';

async function open(page: Page) {
  await page.setViewportSize({ width: 1385, height: 770 });
  await page.goto('main.html#/home?plugins=all&still=1');
  await expect(page.getByRole('button', { name: '搜索' })).toBeVisible();
}

/** For each key matching `keys`, less those scrolled out of the right list: its name, and whether a click at the middle of its raised face (its last svg) lands on it. */
const pointer = (page: Page, keys: string) =>
  page.locator('[data-page="home"]').evaluate(
    (home, keys) =>
      [...home.querySelectorAll(keys)].filter((b) => !b.closest('[data-out]')).map((b) => {
        const svgs = b.querySelectorAll(':scope svg[width]');
        const r = (svgs[svgs.length - 1] ?? b).getBoundingClientRect();
        return { name: b.getAttribute('aria-label') ?? b.textContent, hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('button') === b };
      }),
    keys,
  );

test('home: every key, card and slot of the tilted watch takes a click at the middle of its drawn face', async ({ page }) => {
  await open(page);
  expect((await pointer(page, 'button')).filter((k) => !k.hit).map((k) => k.name)).toEqual([]);
});

test('home finishes opening when disabled tools remove a row during the entrance', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/home?plugins=-screen_reading,-voice');
  await expect(page.getByRole('button', { name: '搜索' })).toBeVisible();
  await settle(page);
  await page.getByRole('button', { name: '搜索' }).click();
  await expect(page.getByRole('dialog', { name: '搜索' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('home list: in 开发者模式 the wheel reaches 诊断', async ({ page }) => {
  await open(page);
  const shown = async () => (await pointer(page, '[aria-label="工具"] button')).filter((k) => k.hit).map((k) => k.name);
  expect(await shown()).not.toContain('诊断');
  await page.getByRole('button', { name: '搜索' }).hover();
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 100);
  await page.mouse.move(5, 5);
  await expect.poll(shown).toContain('诊断');
  await page.getByRole('button', { name: '诊断' }).click();
  await expect(page).toHaveURL(/#\/diag/);
});

test('the quit dialog keeps keyboard focus across the white band and returns it on dismissal', async ({ page }) => {
  await open(page);
  const power = page.getByRole('button', { name: '退出 Agentic Complex' });
  await power.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  const box = (await dialog.boundingBox())!;
  await page.mouse.click(12, box.y + box.height / 2);
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: '退出', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: '取消' })).toBeFocused();
  await page.mouse.click(12, box.y / 2);
  await expect(power).toBeFocused();
});

test('the stop key of the computer-use banner takes a click under the window-drag strip', async ({ page }) => {
  await page.goto('main.html#/home?demo=computer-use');
  await page.locator('[data-stub="Banner"]').getByRole('button').click({ trial: true, timeout: 5000 });
});
