import { expect, test, type Page } from '@playwright/test';

async function open(page: Page) {
  await page.addInitScript(() => localStorage.setItem('ef.devMode', '1'));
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

test('home list: in 开发者模式 the wheel reaches the developer views', async ({ page }) => {
  await open(page);
  const shown = async () => (await pointer(page, '[aria-label="工具"] button')).filter((k) => k.hit).map((k) => k.name);
  expect(await shown()).not.toContain('诊断');
  await page.getByRole('button', { name: '搜索' }).hover();
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 100);
  await page.mouse.move(5, 5);
  await expect.poll(shown).toEqual(expect.arrayContaining(['诊断', '对话轮次', '日志', '管线']));
  await page.getByRole('button', { name: '对话轮次' }).click();
  await expect(page).toHaveURL(/#\/diag\?.*tab=turns/);
});

test('the stop key of the computer-use banner takes a click under the window-drag strip', async ({ page }) => {
  await page.goto('main.html#/home?demo=computer-use');
  await page.locator('[data-stub="Banner"]').getByRole('button').click({ trial: true, timeout: 5000 });
});
