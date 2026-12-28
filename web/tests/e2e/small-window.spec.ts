import { expect, test, type Page } from '@playwright/test';
import en from '../../../protocol/i18n/en/mmd.json' with { type: 'json' };
import ja from '../../../protocol/i18n/ja/mmd.json' with { type: 'json' };
import zh from '../../../protocol/i18n/zh-Hans/mmd.json' with { type: 'json' };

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

    for (const hash of ['diag?plugins=all', 'diag?tab=usage', 'diag?tab=errors']) {
      await open(page, hash, lang);
      expect(await sideways(page), hash).toEqual([]);
    }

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

test('诊断\'s 总览 scrolls in its own area, and fits 1280 × 800 with the features that are on by default', async ({ page }) => {
  const scrolls = () => page.locator('main').evaluate((main) => [main, main.querySelector('[data-row="agentd"]')!.parentElement!.parentElement!].map((e) => e.scrollHeight > e.clientHeight + 1));
  await open(page, 'diag?tab=overview', 'zh-Hans');
  await expect(page.locator('main [data-row="agentd"]')).toBeVisible();
  expect(await scrolls()).toEqual([false, true]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(scrolls).toEqual([false, false]);
  // The least window at larger interface scales.
  for (const width of [800, 720]) {
    await page.setViewportSize({ width, height: 600 });
    const past = await page.locator('main [data-stub="DeviceRow"]').evaluateAll((rows) =>
      rows.filter((row) => [...row.children].some((cell) => cell.getBoundingClientRect().right > row.getBoundingClientRect().right + 1 || cell.scrollWidth > cell.clientWidth + 1))
        .map((row) => row.textContent),
    );
    expect(past, `past the end of a row or cell at ${width}`).toEqual([]);
  }
});

for (const [lang, t] of Object.entries({ 'zh-Hans': zh, en, ja }))
  test(`adding dances with long names and going on with the setlist fit beside their neighbours (${lang})`, async ({ page }) => {
    await open(page, 'character?pane=mmd', lang);
    const key = (name: string) => page.getByRole('button', { name, exact: true });
    await key(t.page.importMmd).first().click();
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('checkbox').nth(1).click();
    await sheet.getByRole('textbox').first().fill('とても長い曲名のサンプルソング feat. ながいなまえ');
    await sheet.locator('[data-stub="Btn"][data-variant="primary"]').click();
    const result = page.locator('[data-motion-import]');
    await expect(result.getByRole('button')).toBeVisible();
    expect(await sideways(page)).toEqual([]);
    const inside = () => page.locator('[data-pane="mmd"]').evaluate((panel) => {
      const right = panel.getBoundingClientRect().right;
      return [...panel.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().right > right).map((b) => b.textContent);
    });
    expect(await inside()).toEqual([]);
    const under = await page.locator('[data-pane="mmd"] ul').first().evaluate((list) => {
      const { bottom } = list.parentElement!.getBoundingClientRect();
      return document.querySelector('[data-playlist]')!.getBoundingClientRect().top - bottom;
    });
    expect(under, 'the setlist lies over the library').toBeGreaterThanOrEqual(0);
    const chips = page.locator('[data-mmd][data-selected] [data-kind="dance"] i').locator('..').last();
    expect(await chips.evaluate((e) => e.scrollWidth - e.clientWidth), 'the chips run over the length').toBeLessThanOrEqual(0);
    // Another dance picked folds the result away, and the search has the key.
    await page.locator('[data-mmd] button[aria-pressed="false"]').first().click();
    await expect(key(t.library.addAll)).toBeVisible();
    expect(await inside()).toEqual([]);
    await key(t.library.addAll).click();
    await key(t.setlist.playAll).click();
    await page.locator('[data-playlist] [data-stub="GameSeg"] + [data-stub="Btn"]').click();
    await expect(key(t.setlist.playFromStart)).toBeVisible();
    expect(await inside()).toEqual([]);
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
