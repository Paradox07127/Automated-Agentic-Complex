import { expect, test, type Page } from '@playwright/test';

// The main pages at the smallest window (800×600) and at 1280×800, with the longest names: the page does not scroll sideways,
// no text runs past the window, and text cut short ends in an ellipsis and carries a title.

/** Demo names and titles swapped for long ones in the drawn text; the elements' own titles keep the demo text. */
const LONG: ReadonlyArray<readonly [string, string]> = [
  ['示例乙', '示例乙·阿斯特丽德·冯·霍恩海姆'],
  ['示例甲', '示例甲·伊莉雅斯菲尔·冯·艾因兹贝伦'],
  ['示例丙', '示例丙·长名字测试用角色全称'],
  ['周报整理', '周报整理：本周全部项目的提交、会议纪要与待办合并成一份给经理的长周报'],
  ['应龙特勤队见面会', '应龙特勤队见面会以及之后的全体成员聚餐和下季度行动计划讨论'],
  ['小林', '小林·一个非常非常长的称呼'],
  ['交报销单', '交报销单并附上十月份所有差旅发票与出租车行程单的扫描件'],
  ['坐姿待机', '坐姿待机并注视屏幕右下角的系统通知区域'],
];

const PAGES = [
  'chat?plugins=all',
  'home?plugins=all',
  'memory?plugins=all',
  'character?pane=overview',
  'character?pane=manage',
  'character?pane=look',
  'character?pane=motion',
  'character?pane=chain',
  'character?pane=voice',
  'character?pane=mmd',
  'onboarding',
  'onboarding?demo=char',
  'onboarding?demo=chat-ok',
  'onboarding?demo=voice',
  ...['general', 'behavior', 'render', 'perm', 'kernel', 'privacy', 'keys', 'about'].map((g) => `settings?plugins=all&group=${g}`),
  ...['ov', 'char', 'tm', 'dt'].map((t) => `overview?plugins=all&tab=${t}`),
  ...['run', 'sched', 'done'].map((t) => `tasks?plugins=all&tab=${t}`),
  ...['projects', 'activity', 'pipeline'].map((v) => `memory?plugins=all&source=dev&view=${v}`),
  ...['overview', 'proc', 'render', 'flow', 'state', 'turns', 'lanes', 'behavior', 'logs'].map((t) => `diag?plugins=all&source=dev&tab=${t}`),
];

async function open(page: Page, w: number, h: number, hash: string) {
  await page.setViewportSize({ width: w, height: h });
  await page.goto('about:blank');
  await page.goto(`main.html#/${hash}${hash.includes('?') ? '&' : '?'}still=1`);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function lengthen(page: Page) {
  await page.evaluate((map) => {
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const t = map.reduce((s, [a, b]) => s.split(a).join(b), (n as Text).data);
      if (t !== (n as Text).data) (n as Text).data = t;
    }
    // The bar refits its readouts in a ResizeObserver, which runs at the next frame.
    return new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  }, LONG as Array<[string, string]>);
}

/** One line per fault: sideways page scroll, text past the window's right edge, text cut without an ellipsis or a title. */
function faults(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const vw = window.innerWidth;
    if (document.documentElement.scrollWidth > vw) out.push(`page ${document.documentElement.scrollWidth} wide in ${vw}`);
    const say = (e: Element) => `${e.tagName.toLowerCase()} "${(e.textContent ?? '').trim().slice(0, 32)}"`;
    /** The nearest box that clips or scrolls the element sideways. */
    const box = (e: Element) => {
      for (let p = e.parentElement; p; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') return p;
      return null;
    };
    for (const e of document.querySelectorAll('body *')) {
      if (!e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      if (e.closest('[aria-hidden="true"], svg, input, textarea')) continue;
      if (![...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) continue;
      const s = getComputedStyle(e);
      const r = e.getBoundingClientRect();
      const b = box(e);
      const q = b?.getBoundingClientRect();
      if (r.right > vw + 1 && !(q && q.right <= vw + 1)) out.push(`past the right edge: ${say(e)}`);
      // A scroller shows the rest on scrolling; a box that only clips hides it. A box under 3 px holds text for screen readers.
      // A box that ends in its own ellipsis (text-overflow, or the top bar's data-cut="end") with a title shows the cut as cut.
      const bs = b && getComputedStyle(b);
      const marked = !!b && (bs!.textOverflow === 'ellipsis' || (b as HTMLElement).dataset.cut === 'end') && !!b.closest('[title]');
      if (b && q && q.width > 2 && !marked && !['auto', 'scroll'].includes(bs!.overflowX) && (r.right > q.right + 1 || r.left < q.left - 1)) out.push(`cut by its box: ${say(e)}`);
      // clientWidth ≤ 2: text for screen readers only.
      if (e.clientWidth > 2 && s.overflowX !== 'visible' && e.scrollWidth > e.clientWidth + 1 && (s.textOverflow !== 'ellipsis' || !e.closest('[title]'))) {
        out.push(`cut ${e.scrollWidth}>${e.clientWidth}${s.textOverflow === 'ellipsis' ? ' without a title' : ''}: ${say(e)}`);
      }
    }
    return out;
  });
}

/** Display languages to check, comma separated; zh-Hans opens the pages without `lang`. */
const LANGS = (process.env.EF_OVERFLOW_LANGS ?? 'zh-Hans').split(',');

for (const lang of LANGS) for (const [w, h] of [[800, 600], [1280, 800]] as const) {
  for (const page0 of PAGES) {
    const hash = lang === 'zh-Hans' ? page0 : `${page0}${page0.includes('?') ? '&' : '?'}lang=${lang}`;
    test(`${w}×${h} ${hash}: no sideways scroll, nothing past the edge, cut text has an ellipsis and a title`, async ({ page }) => {
      await open(page, w, h, hash);
      await expect(page.locator('main').first()).toBeVisible();
      await lengthen(page);
      expect(await faults(page)).toEqual([]);
    });
  }
}

test('800: 已保存 after a text row saves leaves the field its width', async ({ page }) => {
  await open(page, 800, 600, 'settings?plugins=all&group=general&item=proxy');
  const row = page.locator('[data-row="proxy"]');
  const field = row.getByRole('textbox');
  await field.scrollIntoViewIfNeeded();
  const before = (await field.boundingBox())!.width;
  await field.fill('http://proxy-gateway.internal.example.com:31280');
  await field.press('Enter');
  await expect(row.getByText('已保存')).toBeVisible();
  expect((await field.boundingBox())!.width).toBe(before);
  expect(await faults(page)).toEqual([]);
});

test('800: a long 当前状态 on 总览 stays on one line inside its tag', async ({ page }) => {
  await open(page, 800, 600, 'character?pane=overview');
  const tag = page.locator('[data-g="tags"] > span').first();
  await expect(tag).toBeVisible();
  await lengthen(page);
  const [height, key] = await tag.evaluate((t) => [t.getBoundingClientRect().height, t.firstElementChild!.getBoundingClientRect().height]);
  expect(key).toBeLessThanOrEqual(20);
  expect(height).toBeLessThanOrEqual(30);
  expect(await faults(page)).toEqual([]);
});

test('800: every label of the MMD detail stays on one line', async ({ page }) => {
  await open(page, 800, 600, 'character?pane=mmd');
  await page.getByRole('button', { name: '导入 MMD…' }).click();
  const dialog = page.getByRole('dialog', { name: '导入 MMD' });
  await dialog.getByRole('button', { name: '导入', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const labels = page.locator('main dl dt');
  await expect(labels.first()).toBeVisible();
  const lines = await labels.evaluateAll((ds) =>
    ds.map((d) => {
      const s = getComputedStyle(d);
      return [d.textContent ?? '', d.getBoundingClientRect().height / (parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.2)] as const;
    }),
  );
  for (const [k, n] of lines) expect(n, k).toBeLessThan(1.5);
});
