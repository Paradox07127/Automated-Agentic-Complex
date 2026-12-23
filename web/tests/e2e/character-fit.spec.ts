import { expect, test, type Locator, type Page } from '@playwright/test';

// The character page at the smallest window (900 × 600): what the user reads and clicks stays inside its box and in reach.

async function open(page: Page, query: string, lang?: 'en' | 'ja') {
  await page.goto('about:blank');
  await page.goto(`main.html#/character?${query}${lang ? `&lang=${lang}` : ''}`);
  await expect(page.locator('[data-page="character"]')).toBeVisible();
}

/** A panel tab, from the bar or from its overflow menu. */
async function tab(page: Page, name: string) {
  const t = page.getByRole('tab', { name, exact: true });
  if (await t.isVisible()) return t.click();
  await page.locator('[data-g="detail"] button[aria-haspopup="menu"]').first().click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
});

test('a section chip on 开关 brings its section to the top of the list', async ({ page }) => {
  await open(page, 'still=1&pane=motion', 'en');
  await tab(page, 'On / Off');
  const chips = page.getByRole('group', { name: 'Jump to section' }).getByRole('button');
  await chips.nth(1).click();
  const at = await page.evaluate(() => {
    const sec = document.querySelectorAll('[data-motion-switches] [data-group]')[1]!;
    const list = sec.parentElement!;
    return { top: sec.getBoundingClientRect().top - list.getBoundingClientRect().top, room: list.scrollHeight - list.clientHeight - list.scrollTop };
  });
  expect(at.room).toBeGreaterThan(0);
  expect(Math.abs(at.top)).toBeLessThanOrEqual(1);
});

test('a running package import leaves the 全部角色 heads clickable', async ({ page }) => {
  // Not still: the fake import holds its progress on screen for a while.
  await open(page, 'pane=overview');
  await page.locator('[data-stub="HeadStrip"] button:not([data-head])').last().click();
  await page.getByRole('dialog').getByRole('button', { name: '导入 2 个' }).click();
  const keys = page.locator('[data-char-keys]');
  await expect(keys.getByRole('status')).toBeVisible();
  await keys.getByRole('button', { name: '全部角色' }).click();
  const heads = keys.getByRole('dialog').locator('nav button');
  await expect(heads.first()).toBeVisible();
  const hit = await heads.evaluateAll((all) =>
    all.map((b) => {
      const r = b.getBoundingClientRect();
      return b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }),
  );
  expect(hit).not.toContain(false);
});

test('全部角色 at its tallest stays inside the scene', async ({ page }) => {
  await open(page, 'still=1&pane=overview');
  const keys = page.locator('[data-char-keys]');
  await keys.getByRole('button', { name: '全部角色' }).click();
  const at = await keys.getByRole('dialog').evaluate((pop) => {
    let scene = pop.parentElement;
    while (scene && !getComputedStyle(scene).containerName.split(' ').includes('op')) scene = scene.parentElement;
    const r = pop.getBoundingClientRect();
    return { tallestTop: r.bottom - parseFloat(getComputedStyle(pop).maxHeight), sceneTop: scene!.getBoundingClientRect().top };
  });
  expect(at.tallestTop).toBeGreaterThanOrEqual(at.sceneTop);
});

for (const [lang, w, h] of [['en', 1280, 800], ['ja', 1280, 800], ['ja', 1600, 900]] as const) {
  test(`the mod switches' preview status reads in full in ${lang} at ${w}×${h}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await open(page, 'still=1&pane=look', lang);
    await page.locator('[data-imported] button').first().click();
    await tab(page, lang === 'en' ? 'Mod Switches' : 'MODスイッチ');
    const sync = page.locator('[data-sync]');
    await expect(sync).toBeVisible();
    const fit = await sync.evaluate((e) => ({ need: e.scrollWidth, have: e.clientWidth }));
    expect(fit.need).toBeLessThanOrEqual(fit.have);
  });
}

test('swap candidates in the inspector keep their names readable', async ({ page }) => {
  await open(page, 'still=1&pane=chain', 'en');
  await page.getByRole('button', { name: /^Check/ }).click();
  await page.locator('[data-problem="gap"]').first().click();
  // The clip sits under the inspector at this width: the canvas takes the click as a keyboard user's would.
  await page.locator('[data-shape="card"]').filter({ hasText: 'heart_a' }).first().evaluate((e: HTMLElement) => e.click());
  await page.getByText('Swap or insert before', { exact: true }).click();
  const ins = page.getByRole('complementary', { name: 'Inspector' });
  await expect(ins.locator('[data-cand]').first()).toBeVisible();
  const rows = await ins.evaluate((box) => {
    const edge = box.getBoundingClientRect().right;
    return [...box.querySelectorAll('[data-cand]')].map((row) => ({
      name: row.firstElementChild!.textContent,
      width: row.firstElementChild!.getBoundingClientRect().width,
      out: row.getBoundingClientRect().right > edge + 1,
    }));
  });
  for (const r of rows) {
    expect(r.out, r.name ?? '').toBe(false);
    expect(r.width, r.name ?? '').toBeGreaterThanOrEqual(80);
  }
});

test("her shadow's span on the room follows the stage in every language", async ({ page }) => {
  const offset = async (lang?: 'en' | 'ja') => {
    await open(page, 'still=1&pane=look', lang);
    // A character whose package has no stage of its own stands on the room's shadow.
    await page.locator('[data-head]').nth(1).click();
    await page.getByRole('dialog').getByRole('button').last().click();
    const shadow = page.locator('[data-room-shadow]');
    await expect(shadow).toHaveCount(1);
    return shadow.evaluate((d) => d.parentElement!.getBoundingClientRect().right - document.querySelector('[data-preview-stage]')!.getBoundingClientRect().right);
  };
  const zh = await offset();
  expect(await offset('en')).toBe(zh);
  expect(await offset('ja')).toBe(zh);
});

test("her shadow's span on the room stops where the detail panel starts at every width", async ({ page }) => {
  const offset = async (width: number) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, 'still=1&pane=look');
    await page.locator('[data-head]').nth(1).click();
    await page.getByRole('dialog').getByRole('button').last().click();
    const shadow = page.locator('[data-room-shadow]');
    await expect(shadow).toHaveCount(1);
    return shadow.evaluate((d) => d.parentElement!.getBoundingClientRect().right - document.querySelector('[data-preview-stage]')!.getBoundingClientRect().right);
  };
  // 2400 wide: the panel is at its widest, which neither the room nor the stage can miss.
  expect(Math.abs((await offset(1280)) - (await offset(2400)))).toBeLessThanOrEqual(1);
});

/** Text under `boxes` that runs past its own box with no title on it or above it to read it from. */
function cutUntitled(boxes: Locator) {
  return boxes.evaluateAll((all) =>
    all.flatMap((root) =>
      [...root.querySelectorAll('*')]
        .filter((e) => [...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim()))
        .filter((e) => e.checkVisibility() && e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1 && !e.closest('[title]'))
        .map((e) => (e.textContent ?? '').trim()),
    ),
  );
}

/** The motion editor on the 思考 chain with its loop picked: a long chain, a loop's own settings and both inspector keys. */
async function thinkingLoop(page: Page, lang?: 'en' | 'ja') {
  await open(page, 'still=1&pane=chain', lang);
  await page.locator('button[aria-haspopup="listbox"]').first().click();
  await page.getByRole('option').nth(1).click();
  await page.locator('[data-shape="card"]').filter({ hasText: 'ponder_loop' }).first().evaluate((e: HTMLElement) => e.click());
  await expect(page.locator('[data-inspector="seg"]')).toBeVisible();
}

test('clip library rows keep their poses and length inside the column', async ({ page }) => {
  await open(page, 'still=1&pane=chain', 'en');
  const out = await page.getByRole('complementary', { name: 'Clip library' }).evaluate((lib) => {
    const edge = lib.querySelector('[data-lib-item]')!.parentElement!.parentElement!.getBoundingClientRect().right;
    return [...lib.querySelectorAll('[data-lib-item]')].filter((r) => r.getBoundingClientRect().right > edge + 1).map((r) => r.textContent);
  });
  expect(out).toEqual([]);
});

for (const lang of ['en', 'ja'] as const) {
  test(`graph cards cut short carry their whole text as a title in ${lang}`, async ({ page }) => {
    await thinkingLoop(page, lang);
    expect(await cutUntitled(page.locator('[data-shape="card"]'))).toEqual([]);
  });
}

test("the inspector's keys read in full inside the inspector", async ({ page }) => {
  await thinkingLoop(page, 'en');
  const ins = page.getByRole('complementary', { name: 'Inspector' });
  const keys = await ins.evaluate((box) => {
    const edge = box.querySelector('[data-inspector]')!.getBoundingClientRect().right;
    return [...box.querySelectorAll('[data-inspector] > :last-child button')].map((b) => ({
      name: b.textContent,
      out: b.getBoundingClientRect().right > edge + 1 || [...b.querySelectorAll('span')].some((s) => s.scrollWidth > s.clientWidth + 1),
    }));
  });
  expect(keys.length).toBe(2);
  for (const k of keys) expect(k.out, k.name ?? '').toBe(false);
});

test("a loop's arrangement note reads in full", async ({ page }) => {
  await thinkingLoop(page, 'en');
  const note = page.locator('[data-inspector="seg"] h3 em').filter({ hasText: /^Only how long/ });
  const fit = await note.evaluate((e) => ({ right: e.getBoundingClientRect().right, edge: e.closest('[data-inspector]')!.firstElementChild!.getBoundingClientRect().right }));
  expect(fit.right).toBeLessThanOrEqual(fit.edge);
});

for (const lang of ['en', 'ja'] as const) {
  test(`the timeline's labels cut short carry a title in ${lang}`, async ({ page }) => {
    await thinkingLoop(page, lang);
    expect(await cutUntitled(page.locator('[data-timeline]'))).toEqual([]);
  });
}

for (const lang of ['en', 'ja'] as const) {
  test(`the wardrobe head and its import key read in full in ${lang}`, async ({ page }) => {
    await open(page, 'still=1&pane=look', lang);
    const head = page.locator('[data-stub="PanelSec"]').first();
    await expect(head).toBeVisible();
    const cut = await head.evaluate((h) => [...h.querySelectorAll('h3, button span')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
    expect(cut).toEqual([]);
  });
}

for (const [lang, w, h] of [['en', 900, 600], ['en', 1385, 770], ['ja', 900, 600]] as const) {
  test(`声线's interface row keeps its name, its refusal and the key to Features inside the row in ${lang} at ${w}×${h}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    // No voice saved for the GPT-SoVITS interface: the row's lamp says so at its full length.
    await open(page, 'still=1&demo=voice-api-empty&pane=voice', lang);
    await tab(page, lang === 'en' ? 'Voice Style' : '声質');
    const row = page.locator('[data-nav-target="set-voice_interface"]');
    await expect(row.locator('[data-stub="StatusLamp"]')).toHaveAttribute('data-tone', 'failed');
    const fit = await row.evaluate((r) => {
      const name = r.querySelector('[data-stub="StatusLamp"]')!.previousElementSibling!;
      const key = [...r.querySelectorAll('button')].pop()!;
      const title = r.querySelector('#set-voice_interface-title')!;
      return {
        need: r.scrollWidth, have: r.clientWidth, nameH: name.getBoundingClientRect().height, line: parseFloat(getComputedStyle(name).lineHeight),
        keyRight: key.getBoundingClientRect().right, right: r.getBoundingClientRect().right,
        titleW: title.scrollWidth, labW: r.firstElementChild!.getBoundingClientRect().width,
      };
    });
    expect(fit.need).toBeLessThanOrEqual(fit.have);
    expect(fit.keyRight).toBeLessThanOrEqual(fit.right);
    expect(fit.nameH).toBeLessThanOrEqual(fit.line * 2 + 1);
    // The row's own title keeps room beside the control.
    expect(fit.titleW).toBeGreaterThan(0);
    expect(fit.labW).toBeGreaterThanOrEqual(fit.titleW);
  });
}

test('an outfit import leaves the panel tabs uncovered', async ({ page }) => {
  await open(page, 'still=1&pane=look', 'en');
  await page.getByRole('button', { name: 'Import Mod…' }).first().click();
  await expect(page.getByRole('status').filter({ hasText: 'Imported' }).first()).toBeVisible();
  await page.waitForTimeout(500);
  const covered = await page.locator('[data-g="detail"] [role="tab"]').evaluateAll((tabs) =>
    tabs.filter((t) => {
      const r = t.getBoundingClientRect();
      return [r.left + 4, r.left + r.width / 2, r.right - 4].some((x) => [r.top + 4, r.top + r.height / 2].some((y) => !t.contains(document.elementFromPoint(x, y))));
    }).map((t) => t.textContent),
  );
  expect(covered).toEqual([]);
});

test('the dance page tabs keep their names inside the tabs in ja', async ({ page }) => {
  await open(page, 'still=1&pane=mmd', 'ja');
  const tabs = page.locator('[data-g="detail"] [role="tab"]');
  await expect(tabs.first()).toBeVisible();
  const out = await tabs.evaluateAll((all) => all.filter((t) => [...t.children].some((c) => c.getBoundingClientRect().right > t.getBoundingClientRect().right + 1)).map((t) => t.textContent));
  expect(out).toEqual([]);
});

test('the first head stays whole while the heads slide in', async ({ page }) => {
  await open(page, 'pane=overview');
  const first = page.locator('[data-head]').first();
  await expect(first).toBeVisible();
  // Partway through the entrance, while the heads still sit left of their places.
  const cut = await first.evaluate(async (head) => {
    for (const a of document.getAnimations()) {
      const t = a.effect instanceof KeyframeEffect ? a.effect.target : null;
      if (t && head.parentElement!.contains(t)) {
        a.pause();
        a.currentTime = 110;
      }
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    // Any box above it that cuts what leaves its left edge.
    const left = head.getBoundingClientRect().left;
    const cutBy: string[] = [];
    for (let a = head.parentElement; a; a = a.parentElement) {
      if (getComputedStyle(a).overflowX !== 'visible' && left < a.getBoundingClientRect().left + a.clientLeft) cutBy.push(a.className);
    }
    return cutBy;
  });
  expect(cut).toEqual([]);
});

test("the inspector's joint rows carry their whole names when cut", async ({ page }) => {
  await open(page, 'still=1&pane=chain', 'en');
  // The clip after the stance: both joints name the stance.
  await page.locator('[data-shape="card"]').nth(1).evaluate((e: HTMLElement) => e.click());
  const joints = page.locator('[data-param^="joint"]');
  await expect(joints.first()).toBeVisible();
  expect(await cutUntitled(joints)).toEqual([]);
});
