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

    for (const hash of ['diag?plugins=all', 'diag?tab=usage', 'diag?tab=errors']) {
      await open(page, hash, lang);
      expect(await sideways(page), hash).toEqual([]);
    }

    await open(page, 'overview?plugins=all', lang);
    await page.getByRole('radio', { name: lang === 'en' ? 'Motions' : 'モーション', exact: true }).click();
    expect(await sideways(page)).toEqual([]);

    await open(page, 'character?plugins=all&pane=chain', lang);
    await page.getByRole('radio', { name: lang === 'en' ? 'Wiring' : '配線図' }).click();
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

/** The boxes of `selector` that their own words run out of or that cut them. */
const cramped = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((all) =>
    all.filter((e) => {
      const words = document.createRange();
      words.selectNodeContents(e.querySelector('[class*="label"]') ?? e);
      const w = words.getBoundingClientRect(), b = e.getBoundingClientRect();
      return w.width === 0 || w.left < b.left - 1 || w.right > b.right + 1 || b.right > innerWidth;
    }).map((e) => e.textContent),
  );

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`the card of a character's update shows every key whole, and its last keys without a scroll (${lang})`, async ({ page }) => {
    await open(page, 'character?pack=updated', lang);
    const card = page.locator('[data-update-card]');
    await card.getByRole('button', { expanded: false }).last().click();
    await card.locator('button[aria-expanded="false"]').first().click();
    await expect(card.locator('dl')).toBeVisible();
    expect(await sideways(page)).toEqual([]);
    expect(await cramped(page, '[data-update-card] [data-stub="Btn"]')).toEqual([]);
    expect(await card.locator('li').evaluateAll((rows) => rows.filter((r) => r.getBoundingClientRect().right > r.closest('[data-update-card]')!.getBoundingClientRect().right - 8).length)).toBe(0);
    await expect(card.locator('footer button').last()).toBeInViewport({ ratio: 1 });
  });

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`a confirm's keys, the dance search and sorting, the live lamp of 日志 and a spoken line show their words whole (${lang})`, async ({ page }) => {
    await open(page, 'diag?plugins=all&tab=overview', lang);
    await page.locator('[data-row="agentd"] [data-stub="Btn"]').first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    expect.soft(await cramped(page, '[role="dialog"] footer [data-stub="Btn"]')).toEqual([]);

    await open(page, 'character?plugins=all&pane=mmd&songs=3', lang);
    const search = page.locator('[data-page="mmd"] [data-stub="SearchField"] input');
    expect.soft(await search.evaluate((e: HTMLInputElement) => {
      const ink = document.createElement('canvas').getContext('2d')!;
      ink.font = getComputedStyle(e).font;
      return ink.measureText(e.placeholder).width - e.clientWidth;
    }), 'the placeholder past its field').toBeLessThanOrEqual(0);
    expect.soft(await cramped(page, '[data-page="mmd"] button[aria-haspopup="menu"]')).toEqual([]);

    await open(page, 'diag?source=dev&plugins=all&tab=logs', lang);
    expect.soft(await cramped(page, '[data-slot="status"]')).toEqual([]);

    await open(page, 'character?plugins=all&pane=voice', lang);
    const line = page.locator('[data-line="done"]');
    await line.getByRole('button').click();
    const shown = await line.locator('[data-sub]').evaluate((e) => {
      const words = document.createRange();
      words.selectNodeContents(e);
      return new Set([...words.getClientRects()].filter((r) => r.top < e.getBoundingClientRect().bottom - 1).map((r) => Math.round(r.top))).size;
    });
    expect.soft(shown, 'lines, whole or in part').toBeLessThanOrEqual(2);
  });

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`no icon on a Home key covers the key's name (${lang})`, async ({ page }) => {
    await open(page, 'home?plugins=all', lang);
    const keys = page.locator('main [data-stub="WatchKey"]');
    await expect(keys.first()).toBeVisible();
    // The keys are tilted, so their layout boxes tell, not their boxes on screen.
    const over = await keys.evaluateAll((all) =>
      all.flatMap((k) => {
        const icon = k.querySelector<HTMLElement>('[data-g="icon"]')!;
        const name = k.querySelector<HTMLElement>('[data-g="label"]')!;
        const past = icon.offsetTop + parseFloat(getComputedStyle(icon.querySelector('svg')!).height) - name.offsetTop;
        return past > 0 ? [`${name.textContent}: ${past}`] : [];
      }),
    );
    expect(over).toEqual([]);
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
    const past = () => page.locator('main [data-stub="DeviceRow"]').evaluateAll((rows) =>
      rows.filter((row) => [...row.children].some((cell) => cell.getBoundingClientRect().right > row.getBoundingClientRect().right + 1 || cell.scrollWidth > cell.clientWidth + 1))
        .map((row) => row.textContent),
    );
    // A curve takes the new width of its cell in the frame after (charts/useWidth.ts).
    await expect.poll(past, `past the end of a row or cell at ${width}`).toEqual([]);
  }
});

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`the dance page has its stage, list, rail and player beside each other, a long name and all (${lang})`, async ({ page }) => {
    await open(page, 'character?pane=mmd&songs=3&drop=demo', lang);
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('checkbox').nth(1).click();
    await sheet.getByRole('textbox').first().fill('とても長い曲名のサンプルソング feat. ながいなまえ');
    await sheet.locator('[data-stub="Btn"][data-variant="primary"]').click();
    const deck = page.locator('[data-page="mmd"] > section[data-source]');
    await expect(deck).toContainText('とても長い');
    expect(await sideways(page)).toEqual([]);
    /** Pairs of these boxes that lie over each other, and those past the window. */
    const crossed = (selector: string) => page.locator(selector).evaluateAll((all) => {
      const boxes = all.map((e) => ({ name: e.getAttribute('aria-label') ?? e.textContent!, r: e.getBoundingClientRect() })).filter(({ r }) => r.width > 0);
      const over = (a: DOMRect, b: DOMRect) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
      return [
        ...boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => over(a.r, b.r)).map((b) => `${a.name} × ${b.name}`)),
        ...boxes.filter(({ r }) => r.left < 0 || r.right > innerWidth || r.bottom > innerHeight).map(({ name }) => `${name} is past the window`),
      ];
    });
    expect(await crossed('[data-preview-stage], [data-pane="mmd"], [data-page="mmd"] > nav, [data-page="mmd"] > section[data-source]')).toEqual([]);
    expect(await crossed('[data-page="mmd"] > section[data-source] :is(button, [data-stub="Slider"])')).toEqual([]);
    expect(await crossed('[data-stage-keys] > *, [data-pane="mmd"]'), 'the view keys on the stage').toEqual([]);
    for (const at of [1, 2, 0]) {
      await page.locator('[data-pane="mmd"] [role="radio"]').nth(at).click();
      expect(await sideways(page), `panel ${at}`).toEqual([]);
      expect(await cramped(page, '[data-page="mmd"] [role="radio"]'), `panel ${at}`).toEqual([]);
    }
    const cut = await page.locator('[data-page="mmd"] :is(nav, section[data-source]) :is(button, [data-label])').evaluateAll((all) =>
      all.filter((e) => e.scrollWidth > e.clientWidth + 1 && !/とても長い/.test(e.textContent!)).map((e) => e.textContent));
    expect(cut, 'words cut').toEqual([]);
    const rail = page.locator('[data-page="mmd"] > nav');
    expect(await rail.evaluate((e) => e.scrollHeight - e.clientHeight), 'the rail scrolls').toBeLessThanOrEqual(0);
  });

test('an open list shows its longest option whole', async ({ page }) => {
  await open(page, 'character?plugins=all&pane=chain', 'en');
  await page.getByRole('radio', { name: 'Wiring' }).click();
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
        return { tab: box('[data-slot="tabs"] [role="tab"][aria-selected="true"]'), plate: box('[data-slot="tabs"]'), title: box('[data-stub="Menu"]') };
      });
      expect(tab.left, hash).toBeGreaterThanOrEqual(plate.left);
      expect(tab.right, hash).toBeLessThanOrEqual(plate.right);
      expect(title.right, hash).toBeLessThanOrEqual(plate.left);
    }
  });

test('the import window takes nine tenths of the window and shows its rows whole', async ({ page }) => {
  await open(page, 'character?pane=motion', 'zh-Hans');
  await page.getByRole('button', { name: '导入角色' }).first().click();
  const pop = page.getByRole('dialog').filter({ has: page.locator('[data-import]') });
  expect((await pop.boundingBox())!.width).toBeCloseTo(810, 0);
  await page.locator('[data-import] [data-package="0"] button').click();
  const cut = await pop.locator('*').evaluateAll((all) => all.filter((e) => getComputedStyle(e).overflowX !== 'visible' && e.clientWidth && e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
  expect(cut).toEqual([]);
});

/** What `selector` cuts, or draws past the box around it or the window. */
const outside = (page: Page, selector: string, around: string) =>
  page.locator(selector).evaluateAll((all, around) =>
    all.filter((e) => {
      const words = document.createRange();
      words.selectNodeContents(e);
      const w = words.getBoundingClientRect(), b = e.getBoundingClientRect(), box = e.closest(around)!.getBoundingClientRect();
      return w.bottom > b.bottom + 1 || w.right > Math.min(box.right, innerWidth) + 1 || w.bottom > box.bottom + 1;
    }).map((e) => e.textContent!.trim()), around);

// The page on a 1280 × 720 screen, and on a 1920 × 1080 one that the system shows at 200%, with 界面缩放 at 125%: the window is as large as either screen lets it be.
for (const [width, height] of [[1024, 538], [768, 394]] as const)
  for (const lang of ['zh-Hans', 'en', 'ja'])
    test(`an enlarged interface on a small screen cuts no name and covers no key (${width} × ${height}, ${lang})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      for (const pane of ['overview', 'motion', 'mmd&songs=3']) {
        await open(page, `character?plugins=all&pane=${pane}`, lang);
        expect.soft(await outside(page, '[data-g="menu"] [data-label]', '[data-g="menu"]'), pane).toEqual([]);
      }
      const over = await page.locator('section[data-source] button').evaluateAll((keys) => {
        const box = keys.map((k) => k.getBoundingClientRect());
        return keys.flatMap((k, i) => box.slice(i + 1).filter((b) => Math.min(b.right, box[i]!.right) - Math.max(b.left, box[i]!.left) > 1 && Math.min(b.bottom, box[i]!.bottom) - Math.max(b.top, box[i]!.top) > 1).map(() => k.getAttribute('aria-label') ?? k.textContent));
      });
      expect.soft(over, 'keys of the dance player under another').toEqual([]);

      await open(page, 'memory?plugins=all&view=activity', lang);
      const past = await page.locator('main button, main [data-stub="Pill"]').evaluateAll((all) => all.filter((e) => e.getBoundingClientRect().right > innerWidth).map((e) => e.textContent!.trim()));
      expect.soft(past, 'past the window').toEqual([]);
      const spare = await page.locator('main input').first().evaluate((e: HTMLInputElement) => {
        const pen = document.createElement('canvas').getContext('2d')!, { font, paddingLeft, paddingRight } = getComputedStyle(e);
        pen.font = font;
        return e.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight) - pen.measureText(e.placeholder).width;
      });
      expect.soft(spare, 'room left by the search box’s hint').toBeGreaterThanOrEqual(0);

      await open(page, 'overview?plugins=all', lang);
      expect.soft(await outside(page, '[data-stub="StatPanel"] :is([data-stub="SecHead"] span, li)', '[data-stub="StatPanel"]')).toEqual([]);

      await open(page, 'tasks?plugins=all&tab=run', lang);
      const step = page.locator('[role="listitem"][data-cur] [title], [role="listitem"][data-cur] > div').first();
      expect.soft(await step.evaluate((e) => {
        const name = document.createRange();
        name.selectNodeContents(e.firstChild!);
        return name.getClientRects().length;
      }), 'lines of the step’s name').toBeLessThanOrEqual(2);
    });

// The least window on Windows, whose 900 × 600 holds the system's frame, with 界面缩放 at 100%. English has the most words there.
test('the smallest page on Windows keeps what a step waits for on one row with its count', async ({ page }) => {
  await page.setViewportSize({ width: 884, height: 561 });
  await open(page, 'tasks?plugins=all&tab=run', 'en');
  const [waits, count] = await page.locator('[role="listitem"][data-cur] :is(em, em + small)').evaluateAll((all) => all.map((e) => e.getBoundingClientRect().top));
  expect(waits).toBe(count);
});

for (const size of [{ width: 768, height: 394 }, { width: 900, height: 600 }, { width: 1280, height: 800 }])
  for (const lang of ['zh-Hans', 'en', 'ja'])
    test(`the occasions of 动作编排 hold their words and show the stage whole at ${size.width} × ${size.height} (${lang})`, async ({ page }) => {
      await page.setViewportSize(size);
      const fits = async (what: string) => {
        expect.soft(await sideways(page), what).toEqual([]);
        expect.soft(await cramped(page, '[data-motion-graph] :is(button, h2, small, dt, dd):visible'), what).toEqual([]);
        await expect.soft(page.locator('[data-preview-stage]'), what).toBeInViewport({ ratio: 1 });
      };
      await open(page, 'character?plugins=all&pane=chain', lang);
      await fits('the first occasion');
      if (size.width <= 900) {
        await page.locator('[data-scene-motions] [data-stub="Select"] button').click();
        await page.getByRole('option').filter({ hasText: /思考中|Thinking/ }).first().click();
      } else await page.locator('[data-scene="session.thinking"] button').click();
      await page.locator('[data-entry="ponder_start"] button').first().click();
      await fits('another motion');
      await page.getByRole('button', { name: { 'zh-Hans': '放一个动作', en: 'Add a Motion', ja: 'モーションを入れる' }[lang]! }).click();
      // The last row lies as low as in a pack's long list.
      await page.addStyleTag({ content: '[data-pick] { margin-bottom: 70px !important }' });
      await page.locator('[data-pick] button').last().click();
      await fits('a motion to put in');
      await open(page, 'character?plugins=all&pane=chain&sel=wave', lang);
      await page.locator('[data-scene-ask] [data-scene] button').first().waitFor();
      expect.soft(await sideways(page), 'which occasion').toEqual([]);
    });

test('a step of 首次设置 scrolled in a low window stays under the header', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 560 });
  await open(page, 'onboarding?demo=chat-key', 'zh-Hans');
  const top = await page.getByRole('heading', { name: '配置 AI 引擎' }).evaluate((e) => {
    let box = e.parentElement!;
    while (getComputedStyle(box).overflowY !== 'auto') box = box.parentElement!;
    return box.scrollHeight > box.clientHeight ? box.getBoundingClientRect().top : null;
  });
  const tab = (await page.getByRole('tab', { selected: true }).boundingBox())!;
  expect(top, 'the top of what scrolls').toBeGreaterThanOrEqual(tab.y + tab.height);
});
