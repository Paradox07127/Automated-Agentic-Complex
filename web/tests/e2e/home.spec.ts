import { expect, test, type Page } from '@playwright/test';

/**
 * For each key matching `keys` on the home page, less those scrolled out of the right list's window: its name, and for each
 * [fx, fy] fraction of its raised face (the slab's last svg; its own box for a key without a slab), whether the pointer
 * there lands on it.
 */
const pointer = (page: Page, keys: string, at: ReadonlyArray<readonly [number, number]>) =>
  page.locator('[data-page="home"]').evaluate(
    (home, [keys, at]) =>
      [...home.querySelectorAll(keys)].filter((b) => !b.closest('[data-out]')).flatMap((b) => {
        const svgs = b.querySelectorAll(':scope svg[width]');
        const r = (svgs[svgs.length - 1] ?? b).getBoundingClientRect();
        const name = b.getAttribute('aria-label') ?? b.textContent;
        return at.map(([fx, fy]) => ({ name, at: `${fx},${fy}`, hit: document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy)?.closest('button') === b }));
      }),
    [keys, at] as const,
  );

test('home: on the tilted watch every key, card and slot takes the pointer at the middle of its drawn face', async ({ page }) => {
  await page.setViewportSize({ width: 1385, height: 770 });
  await page.goto('main.html#/home?plugins=all&still=1');
  await expect(page.getByRole('button', { name: '角色', exact: true })).toBeVisible();
  const misses = (await pointer(page, 'button', [[0.5, 0.5]])).filter((k) => !k.hit).map((k) => k.name);
  expect(misses).toEqual([]);
});

// 主页右列：一屏五行，滚轮滚出第 6–8 行；开发者模式时第 9 行起是诊断和管线。

async function open(page: Page, dev: boolean) {
  await page.addInitScript((d) => localStorage.setItem('ef.devMode', d), dev ? '1' : '0');
  await page.setViewportSize({ width: 1385, height: 770 });
  await page.goto('main.html#/home?plugins=all&still=1');
  await expect(page.getByRole('button', { name: '搜索' })).toBeVisible();
}

/** Names of the list's keys in view and taking the pointer at the middle of their raised face. */
const shown = async (page: Page) => (await pointer(page, '[aria-label="工具"] button', [[0.5, 0.5]])).filter((k) => k.hit).map((k) => k.name);

async function wheel(page: Page, notches: number) {
  const box = (await page.getByRole('button', { name: '搜索' }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < notches; i++) await page.mouse.wheel(0, 100);
  await page.mouse.move(5, 5);
}

const DEV_ROWS = ['诊断', '对话轮次', '日志', '管线'];

test('home list: in 开发者模式 the wheel reaches rows 9 on, the developer views', async ({ page }) => {
  await open(page, true);
  expect(await shown(page)).not.toContain('诊断');
  await wheel(page, 20);
  await expect.poll(() => shown(page)).toEqual(expect.arrayContaining(DEV_ROWS));
  await page.getByRole('button', { name: '对话轮次' }).click();
  await expect(page).toHaveURL(/#\/diag\?.*tab=turns/);
});
