import { expect, test, type Page } from '@playwright/test';
import { settle } from './shots.ts';

// 主页: which key on the tilted watch takes the pointer, the watch's 3D space and tilt, and the right list's rows.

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

test('home: a key takes the pointer near the rim of its raised face, not its neighbour', async ({ page }) => {
  for (const [width, height] of [[1385, 770], [925, 515]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto('about:blank');
    await page.goto('main.html#/home?plugins=all&still=1');
    await expect(page.getByRole('button', { name: '角色', exact: true })).toBeVisible();
    const rim = [[0.05, 0.5], [0.95, 0.5], [0.5, 0.05], [0.5, 0.95]] as const;
    const misses = (await pointer(page, '[aria-label="主要页面"] button, [aria-label="工具"] button', rim)).filter((k) => !k.hit).map((k) => `${k.name} ${k.at}`);
    expect(misses, `${width}`).toEqual([]);
  }
});

test('home: every raised face shares the tipped watch\'s 3D space (nothing between flattens it)', async ({ page }) => {
  await page.setViewportSize({ width: 1385, height: 770 });
  await page.goto('main.html#/home?plugins=all&still=1');
  await expect(page.getByRole('button', { name: '角色', exact: true })).toBeVisible();
  // A key whose action this shell lacks is disabled; dim it as the shell would.
  const flat = await page.locator('[data-page="home"]').evaluate((home) => {
    home.querySelector('[aria-label="工具"] button')!.setAttribute('disabled', '');
    return [...home.querySelectorAll('svg[class*="_top_"]')].flatMap((face) => {
      const out: string[] = [];
      for (let e = face.parentElement; e && !e.hasAttribute('data-tilt'); e = e.parentElement) {
        const s = getComputedStyle(e);
        const why = [s.transformStyle !== 'preserve-3d' && 'flat', +s.opacity < 1 && 'opacity', s.filter !== 'none' && 'filter', s.overflow !== 'visible' && 'overflow'].filter(Boolean);
        if (why.length) out.push(`${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]} ${why.join(',')}`);
      }
      return out;
    });
  });
  expect([...new Set(flat)]).toEqual([]);
});

test('home: once the watch has come in, no finished entrance animation stays held (a held opacity flattens the keys)', async ({ page }) => {
  await page.setViewportSize({ width: 925, height: 515 });
  await page.goto('main.html#/home?plugins=all');
  await expect(page.getByRole('button', { name: '角色', exact: true })).toBeVisible();
  await settle(page);
  const held = await page.locator('[data-hud]').evaluate((hud) =>
    hud
      .getAnimations({ subtree: true })
      .filter((a) => a.playState === 'finished')
      .map((a) => ((a.effect as KeyframeEffect).target as HTMLElement).dataset.g),
  );
  expect(held).toEqual([]);
});

test('home: the tipped face turns to the pointer on the next frame and is not still easing after it', async ({ page }) => {
  await page.setViewportSize({ width: 1385, height: 770 });
  await page.goto('main.html#/home?plugins=all');
  await expect(page.getByRole('button', { name: '角色', exact: true })).toBeVisible();
  const tilt = page.locator('[data-page="home"] [data-tilt]');
  const read = () => tilt.evaluate((e) => new Promise<string>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(getComputedStyle(e).transform)))));
  const rest = await read();
  await page.mouse.move(1300, 700);
  const next = await read();
  await page.waitForTimeout(500);
  expect(next).not.toBe(rest);
  expect(next).toBe(await read());
});

test('home: with reduced motion the tipped face stays put under the pointer', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1385, height: 770 });
  await page.goto('main.html#/home?plugins=all');
  await expect(page.getByRole('button', { name: '角色', exact: true })).toBeVisible();
  const tilt = page.locator('[data-page="home"] [data-tilt]');
  const rest = await tilt.evaluate((e) => getComputedStyle(e).transform);
  await page.mouse.move(1300, 700);
  await page.mouse.move(1310, 710);
  expect(await tilt.evaluate((e) => getComputedStyle(e).transform)).toBe(rest);
});

test('home: in a window wider than the pages\' 1600 the watch ground still fills it edge to edge', async ({ page }) => {
  await page.setViewportSize({ width: 2000, height: 900 });
  await page.goto('main.html#/home?plugins=all&still=1');
  const box = await page.locator('[data-page="home"]').boundingBox();
  expect(box).toMatchObject({ x: 0, width: 2000 });
});

// 主页右列：搜索在上，其下按组排列，各组有标题；滚轮滚出窗口外的组；开发者模式时最后一组是诊断和管线。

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

test('home list: in 开发者模式 the wheel reaches the last group, the developer views under their heading', async ({ page }) => {
  await open(page, true);
  expect(await shown(page)).not.toContain('诊断');
  await wheel(page, 30);
  await expect.poll(() => shown(page)).toEqual(expect.arrayContaining(DEV_ROWS));
  await expect(page.locator('[aria-label="工具"]').getByText('开发者', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '对话轮次' }).click();
  await expect(page).toHaveURL(/#\/diag\?.*tab=turns/);
});
