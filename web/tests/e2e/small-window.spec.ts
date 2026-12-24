import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 900, height: 600 } });

const open = async (page: Page, hash: string, lang: string) => {
  await page.goto('about:blank');
  await page.goto(`main.html#/${hash}&still=1&lang=${lang}`);
  await page.waitForLoadState('networkidle');
};

/** Boxes that scroll or cut their content sideways without an ellipsis; the canvas pans. */
const sideways = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('main *')]
      .filter((e) => {
        const s = getComputedStyle(e);
        return s.overflowX !== 'visible' && s.textOverflow !== 'ellipsis' && e.clientWidth > 150 && e.scrollWidth > e.clientWidth + 1 && !e.closest('[data-cut], header') && !e.querySelector('main, canvas');
      })
      .map((e) => `${e.scrollWidth} in ${e.clientWidth}: ${e.textContent!.trim().slice(0, 40)}`),
  );

for (const lang of ['en', 'ja'])
  test(`nothing runs past its box at the least window size (${lang})`, async ({ page }) => {
    await open(page, 'tasks?plugins=all&tab=sched', lang);
    await page.locator('[data-new]').click();
    await expect(page.getByRole('form')).toBeVisible();
    expect(await sideways(page)).toEqual([]);

    await open(page, 'diag', lang);
    expect(await sideways(page)).toEqual([]);

    await open(page, 'overview?plugins=all', lang);
    await page.getByRole('radio', { name: lang === 'en' ? 'Motions' : 'モーション', exact: true }).click();
    expect(await sideways(page)).toEqual([]);

    await open(page, 'character?plugins=all&pane=chain', lang);
    const inspector = page.locator('aside [data-inspector]');
    const wide = () => inspector.evaluate((e) => e.scrollWidth - e.clientWidth);
    await page.getByRole('button', { name: lang === 'en' ? /^Trigger/ : /^トリガー/ }).first().dispatchEvent('click');
    expect(await wide()).toBe(0);
    await page.locator('main svg path[role="button"], main svg path[tabindex]').last().dispatchEvent('click');
    expect(await wide()).toBe(0);
    const over = await inspector.locator('dt').evaluateAll((keys) =>
      keys.filter((k) => {
        const text = document.createRange();
        text.selectNodeContents(k);
        return text.getBoundingClientRect().right > k.nextElementSibling!.getBoundingClientRect().left;
      }).map((k) => k.textContent),
    );
    expect(over, 'names that run under their value').toEqual([]);
  });

test('an open list shows its longest option whole', async ({ page }) => {
  await open(page, 'character?plugins=all&pane=chain', 'en');
  await page.locator('[data-stub="Select"][data-look="dark"] button').click();
  const cut = await page.getByRole('option').locator('span').evaluateAll((spans) => spans.filter((s) => s.scrollWidth > s.clientWidth).map((s) => s.textContent));
  expect(cut).toEqual([]);
});

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`the selected tab shows whole beside the page's title (${lang})`, async ({ page }) => {
    for (const hash of ['settings?plugins=all&group=about', 'settings?plugins=all&group=kernel', 'diag?source=dev&tab=logs', 'diag?source=dev&tab=lanes']) {
      await open(page, hash, lang);
      const { tab, plate, title } = await page.evaluate(() => {
        const box = (s: string) => document.querySelector(`nav ${s}`)!.getBoundingClientRect().toJSON() as DOMRect;
        return { tab: box('[data-slot="tabs"] :is([role="tab"][aria-selected="true"], [data-tab][data-on])'), plate: box('[data-slot="tabs"]'), title: box('[data-stub="Menu"]') };
      });
      expect(tab.left, hash).toBeGreaterThanOrEqual(plate.left);
      expect(tab.right, hash).toBeLessThanOrEqual(plate.right);
      expect(title.right, hash).toBeLessThanOrEqual(plate.left);
    }
  });

test('the import window takes nine tenths of the window and shows its rows whole', async ({ page }) => {
  await open(page, 'character?pane=motion', 'zh-Hans');
  await page.getByRole('button', { name: '导入角色…' }).first().click();
  const pop = page.getByRole('dialog').filter({ has: page.locator('[data-import]') });
  expect((await pop.boundingBox())!.width).toBeCloseTo(810, 0);
  await page.locator('[data-import] [data-package="0"] button').click();
  const cut = await pop.locator('*').evaluateAll((all) => all.filter((e) => getComputedStyle(e).overflowX !== 'visible' && e.clientWidth && e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
  expect(cut).toEqual([]);
});
