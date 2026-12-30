import { expect, test, type Page } from '@playwright/test';

/** Demo names and titles swapped for long ones in the drawn text; the elements' own titles keep the demo text. */
const LONG: ReadonlyArray<readonly [string, string]> = [
  ['祀', '祀·阿斯特丽德·冯·霍恩海姆'],
  ['佩丽卡', '佩丽卡·伊莉雅斯菲尔·冯·艾因兹贝伦'],
  ['陈千语', '陈千语·长名字测试用角色全称'],
  ['周报整理', '周报整理：本周全部项目的提交、会议纪要与待办合并成一份给经理的长周报'],
  ['应龙特勤队见面会', '应龙特勤队见面会以及之后的全体成员聚餐和下季度行动计划讨论'],
  ['小林', '小林·一个非常非常长的称呼'],
  ['交报销单', '交报销单并附上十月份所有差旅发票与出租车行程单的扫描件'],
  ['0.2.0 beta 2', '关闭的功能显示为带锁的键、免打扰移到桌面轮盘、语音基础模型的下载可以取消'],
  ['坐着待机', '坐着待机并注视屏幕右下角的系统通知区域'],
];

const PAGES = [
  'chat?plugins=all',
  'chat?plugins=all&demo=files',
  'home?plugins=all',
  'memory?plugins=all',
  'character?pane=overview',
  'character?pane=manage',
  'character?pane=motion',
  'character?pane=mmd',
  'character?pane=mocap',
  'onboarding',
  'settings?plugins=all&group=general',
  'settings?plugins=all&group=privacy',
  'overview?plugins=all',
  'inbox',
  'tasks?plugins=all&tab=run',
  'tasks?plugins=all&tab=sessions',
  'diag?plugins=all',
  'diag?plugins=all&tab=usage',
  'diag?plugins=all&tab=errors',
  'diag?plugins=all&tab=logs',
];

async function open(page: Page, hash: string) {
  await page.setViewportSize({ width: 900, height: hash === 'onboarding' ? 560 : 600 });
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
    // Boxes refit in a ResizeObserver, which runs at the next frame.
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
      // A box that ends in its own ellipsis with a title shows the cut as cut.
      const bs = b && getComputedStyle(b);
      const marked = !!b && bs!.textOverflow === 'ellipsis' && !!b.closest('[title]');
      // A canvas viewport (data-cut="pan") shows the rest on panning.
      const pans = !!b && (b as HTMLElement).dataset.cut === 'pan';
      if (b && q && q.width > 2 && !marked && !pans && !['auto', 'scroll'].includes(bs!.overflowX) && (r.right > q.right + 1 || r.left < q.left - 1)) out.push(`cut by its box: ${say(e)}`);
      // clientWidth ≤ 2: text for screen readers only.
      if (e.clientWidth > 2 && s.overflowX !== 'visible' && e.scrollWidth > e.clientWidth + 1 && (s.textOverflow !== 'ellipsis' || !e.closest('[title]'))) {
        out.push(`cut ${e.scrollWidth}>${e.clientWidth}${s.textOverflow === 'ellipsis' ? ' without a title' : ''}: ${say(e)}`);
      }
    }
    return out;
  });
}

for (const hash of PAGES)
  test(`long names at the minimum window size fit on ${hash}`, async ({ page }) => {
    await open(page, hash);
    await expect(page.locator('main').first()).toBeVisible();
    await lengthen(page);
    expect(await faults(page)).toEqual([]);
  });

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`the card table's words fit on a small screen in ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`stack.html?lang=${lang}#/cards`);
    await expect(page.locator('[data-tip] b').first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    expect(await faults(page)).toEqual([]);
  });

test('a slider shorter than the browser\'s own one takes no click meant for the control beside it', async ({ page }) => {
  await open(page, 'character?pane=motion');
  const reading = page.getByRole('button', { name: /^播放速度/ });
  await reading.click({ timeout: 5000 });
  await expect(page.getByRole('textbox', { name: '播放速度' }).or(page.getByRole('spinbutton', { name: '播放速度' }))).toBeFocused();
});
