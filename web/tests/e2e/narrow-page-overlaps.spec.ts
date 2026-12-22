import { expect, test, type Page } from '@playwright/test';

// Page parts that would sit under or run into their neighbours at the smallest window: a timeline key under the dance
// library, the chain timeline's joint values over the next joint, a cut trigger name, a group head's micro label over its
// end ticks, and a stack of service error toasts past the window's foot.

async function open(page: Page, w: number, h: number, url: string) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto('about:blank');
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

for (const lang of ['en', 'ja']) {
  test(`dance timeline keeps its once / loop switch out from under the library drawer in ${lang}`, async ({ page }) => {
    await open(page, 900, 600, `main.html#/character?still=1&pane=mmd&board=1&lang=${lang}`);
    const seg = page.locator('section[data-source] [data-stub="GameSeg"]');
    const drawer = page.locator('[data-g="detail"]');
    await expect(seg).toBeVisible();
    const a = (await seg.boundingBox())!;
    const b = (await drawer.boundingBox())!;
    expect(a.x + a.width <= b.x || a.x >= b.x + b.width || a.y + a.height <= b.y || a.y >= b.y + b.height).toBe(true);
  });
}

test('dance desk foot bar stops at the library drawer and keeps its track switch whole', async ({ page }) => {
  await open(page, 900, 600, 'main.html#/character?still=1&pane=mmd&board=1&lang=en');
  const bar = page.locator('[data-page="mmd"] [data-stub="FootBar"]');
  const drawer = page.locator('[data-g="detail"]');
  await expect(bar).toBeVisible();
  const a = (await bar.boundingBox())!;
  const b = (await drawer.boundingBox())!;
  expect(a.x + a.width).toBeLessThanOrEqual(b.x + 0.5);
  const seg = await bar.locator('[data-stub="GameSeg"]').evaluate((s) => ({ seg: s.getBoundingClientRect().right, hint: s.parentElement!.getBoundingClientRect().right }));
  expect(seg.seg).toBeLessThanOrEqual(seg.hint + 0.5);
});

test('chain page names a cut trigger in full on hover in ja', async ({ page }) => {
  await open(page, 900, 600, 'main.html#/character?still=1&pane=chain&lang=ja');
  const names = page.locator('[data-shape="trigger"] b');
  await expect(names.first()).toBeVisible();
  const cut = await names.evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth && !e.closest('[title]')?.getAttribute('title')?.includes(e.textContent ?? '')).map((e) => e.textContent));
  expect(cut).toEqual([]);
});

test('chain timeline keeps each joint value clear of the next joint in ja', async ({ page }) => {
  await open(page, 900, 600, 'main.html#/character?still=1&pane=chain&board=1&lang=ja');
  await page.locator('[data-shape]').filter({ hasText: '伸懒腰' }).first().click();
  const joints = page.locator('[data-lane="joints"] > span[style]');
  await expect(joints).toHaveCount(4);
  const runs = await joints.evaluateAll((els) =>
    els.flatMap((e, i) => {
      const next = els[i + 1];
      const box = e.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(e);
      // A value moved off the first line must be cut away, not drawn under the lane.
      const clipped = getComputedStyle(e).overflowY === 'clip';
      const text = [...range.getClientRects()].filter((r) => r.width > 0 && (r.top < box.bottom || !clipped));
      return next && text.some((r) => r.right > next.getBoundingClientRect().left || r.top >= box.top + 4) ? [`${e.textContent} runs into ${next.textContent}`] : [];
    }),
  );
  expect(runs).toEqual([]);
  await expect(joints.first()).toHaveAttribute('title', /cm$/);
});

test('a group head keeps its micro label clear of the end ticks', async ({ page }) => {
  await open(page, 900, 600, 'tests/fixtures/catalog/index.html#?c=SecHead&d=numbered&still=1');
  const head = page.locator('[data-stub="SecHead"]');
  const micro = (await head.locator('[data-stub="MicroLabel"]').boundingBox())!;
  const end = (await head.locator('i:last-child').boundingBox())!;
  expect(micro.x + micro.width).toBeLessThanOrEqual(end.x);
});

test('three service error toasts stack inside a 600 px high window', async ({ page }) => {
  await open(page, 900, 600, 'tests/fixtures/catalog/index.html#?c=Toast&d=error&still=1');
  const toast = page.locator('[data-demo="Toast-error"] [data-stub="Toast"]');
  await expect(toast).toBeVisible();
  // The cause form: a service's own text, here a long one, as the host shows it.
  const height = await toast.evaluate((el) => {
    el.setAttribute('data-cause', '');
    const msg = el.querySelector('[data-g="text"]')!;
    msg.textContent = Array.from({ length: 14 }, (_, i) => `line ${i + 1}: upstream returned 529 overloaded_error`).join('\n');
    return el.getBoundingClientRect().height;
  });
  // The host starts 30 px down and keeps 15 px between toasts.
  expect(30 + 3 * height + 2 * 15).toBeLessThanOrEqual(600);
});

test('a damaged package keeps 卸载… off its 重新导入 key in a narrow ja window', async ({ page }) => {
  await open(page, 925, 600, 'main.html#/character?still=1&pane=manage&pkg=damaged&lang=ja');
  const row = page.locator('li[data-bad]');
  await row.hover();
  const reimport = (await row.getByText('再インポート', { exact: true }).boundingBox())!;
  const remove = (await row.getByText('アンインストール…', { exact: true }).boundingBox())!;
  expect(remove.x + remove.width <= reimport.x || remove.x >= reimport.x + reimport.width).toBe(true);
});

test('a dossier row key in en stays clear of its text', async ({ page }) => {
  await open(page, 900, 600, 'main.html#/character?still=1&pane=persona&lang=en');
  const rows = page.locator('[data-stub="DocRow"]');
  await expect(rows.first()).toBeVisible();
  const runs = await rows.evaluateAll((els) =>
    els.flatMap((e) => {
      const [k, v] = [...e.children] as HTMLElement[];
      const range = document.createRange();
      range.selectNodeContents(k!);
      return range.getBoundingClientRect().right > v!.getBoundingClientRect().left ? [k!.textContent] : [];
    }),
  );
  expect(runs).toEqual([]);
});

test('a long catchphrase stays inside its card with its ··· key', async ({ page }) => {
  await open(page, 900, 600, 'tests/fixtures/catalog/index.html#?c=DocList&d=phrases&still=1');
  const list = page.locator('[data-stub="DocList"]');
  await expect(list).toBeVisible();
  const over = await list.evaluate((el) => {
    (el.parentElement as HTMLElement).style.width = '300px';
    el.querySelector('[data-stub="PhraseRow"] b')!.textContent = '说'.repeat(60);
    const more = el.querySelector('[data-stub="PhraseRow"] button')!.getBoundingClientRect();
    return more.right - (el.parentElement as HTMLElement).getBoundingClientRect().right;
  });
  expect(over).toBeLessThanOrEqual(0);
});
