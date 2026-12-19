import { expect, test } from '@playwright/test';
import { collectErrors } from './shots.ts';

// 对话: character tabs in the header, her topics │ stream │ task column.

test('ok: character tabs, her topics with their last line, management by right click, and the composer', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/chat?plugins=all&still=1');
  const tabs = page.getByRole('tablist', { name: '角色' });
  await expect(tabs.getByRole('tab', { name: '示例乙，在桌面' })).toHaveAttribute('aria-selected', 'true');
  const nav = page.getByRole('navigation', { name: '话题' });
  await expect(nav.getByRole('button', { name: /周报整理/ })).toBeVisible();
  await expect(nav.getByRole('button', { name: /HostLink 断线排查/ })).toContainText(/日志里 11:38/);
  await expect(page.getByRole('button', { name: '历史记录' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '管理对话' })).toHaveCount(0);
  await nav.getByRole('button', { name: /HostLink 断线排查/ }).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: /重命名/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  const thread = page.getByRole('region', { name: '消息' });
  await expect(thread.getByRole('group', { name: /^最近 10 分钟前台与旁路/ })).toHaveCount(0);
  await expect(thread.getByRole('button', { name: /打开轮次详情$/ })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '消息' })).toBeVisible();
  await expect(page.getByRole('button', { name: '附加' })).toBeVisible();
  await expect(page.getByRole('button', { name: '停止', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('Q and E step through the character tabs and the thread follows her topic', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/chat?plugins=all&still=1');
  const thread = page.getByRole('region', { name: '消息' });
  await expect(thread.getByText('按项目分组，不要按日期。')).toBeVisible();
  await page.locator('body').press('e');
  await expect(page.getByRole('tab', { name: '示例甲' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('navigation', { name: '话题' }).getByText('协议核心的交接')).toBeVisible();
  await expect(thread.getByText('不急。看完告诉我一声就行。')).toBeVisible();
  await page.locator('body').press('q');
  await expect(page.getByRole('tab', { name: /^示例乙/ })).toHaveAttribute('aria-selected', 'true');
  expect(errors).toEqual([]);
});

test('the topic column starts folded at 925 px and unfolds on demand', async ({ page }) => {
  await page.setViewportSize({ width: 925, height: 515 });
  await page.goto('main.html#/chat?plugins=all&still=1');
  const nav = page.getByRole('navigation', { name: '话题' });
  await expect(nav.getByRole('button', { name: '展开左栏' })).toBeVisible();
  const folded = (await nav.locator('xpath=..').boundingBox())!.width;
  await nav.getByRole('button', { name: '展开左栏' }).click();
  await expect(nav.getByRole('textbox', { name: '搜索话题' })).toBeVisible();
  expect((await nav.locator('xpath=..').boundingBox())!.width).toBeGreaterThan(folded);
});

test('error: the failure shows once, in the message area, and the input box stays', async ({ page }) => {
  await page.goto('main.html#/chat?plugins=all&still=1&state=error');
  const thread = page.getByRole('region', { name: '消息' });
  await expect(thread.getByText(/读取对话失败/)).toBeVisible();
  await expect(thread.getByRole('button', { name: /重试/ })).toBeVisible();
  await expect(page.locator('[data-stub="ErrBar"]')).toHaveCount(1);
  await expect(page.getByText('没读到对话列表')).toHaveCount(0);
  await expect(thread.getByRole('textbox')).toBeVisible();
});

test('1024: an open question opens the stream at its card; its question line is on the first screen', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.goto('main.html#/chat?plugins=all&still=1');
  const card = page.locator('[data-pending]').first();
  await expect(card).toBeVisible();
  const gap = () =>
    card.evaluate((c) => {
      let el = c.parentElement;
      while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
      return c.getBoundingClientRect().top - (el?.getBoundingClientRect().top ?? 0);
    });
  // At the top, or as near as the stream's end lets it scroll.
  await expect.poll(gap).toBeGreaterThanOrEqual(0);
  await expect.poll(gap).toBeLessThan(120);
  await expect(page.getByText('周报里要不要包含外部会话的提交？')).toBeInViewport();
});

test('without an open question the stream stays at the bottom after late content (turn tags, cards) settles', async ({ page }) => {
  await page.goto('main.html#/chat?plugins=all&still=1&demo=sparse');
  const last = page.locator('[data-kind="ai"]').last();
  await expect(last).toBeVisible();
  await expect(page.locator('[data-pending]')).toHaveCount(0);
  await page.waitForTimeout(1500);
  const gap = await last.evaluate((t) => {
    let el: HTMLElement | null = t as HTMLElement;
    while (el && !/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
    return el ? el.scrollHeight - el.scrollTop - el.clientHeight : -1;
  });
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThan(1);
});

test('chat default: the command bar is visible, no right column, the stream spans the plate with heads 24 px in from its edges; at 1440 the composer band spans it at the bottom', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/chat?plugins=all&still=1');
  const thread = page.getByRole('region', { name: '消息' });
  await expect(thread.getByText('按项目分组，不要按日期。')).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: /轮次详情|任务/ })).toHaveCount(0);
  const pane = (await thread.boundingBox())!;
  const hers = (await page.locator('[data-kind="ai"] [data-head]').last().boundingBox())!;
  const mine = (await page.locator('[data-kind="me"] [data-head]').last().boundingBox())!;
  expect(Math.abs(hers.x - pane.x - 24)).toBeLessThanOrEqual(2);
  expect(Math.abs(pane.x + pane.width - mine.x - mine.width - 24)).toBeLessThanOrEqual(2);
  await page.setViewportSize({ width: 1440, height: 900 });
  const wide = (await thread.boundingBox())!;
  const band = (await thread.locator('[data-g="composer"]').boundingBox())!;
  expect(Math.abs(band.width - wide.width)).toBeLessThanOrEqual(2);
  expect(band.y).toBeGreaterThan(wide.y + wide.height / 2);
  expect(errors).toEqual([]);
});

test('chat default: the inline task opens the 任务 tab in the right column, its 关闭 key closes it', async ({ page }) => {
  await page.goto('main.html#/chat?plugins=all&still=1');
  await page.getByRole('button', { name: /^任务 整理本周提交周报/ }).click();
  const col = page.getByRole('complementary', { name: '任务', exact: true });
  await expect(col).toBeVisible();
  await expect(col.getByRole('heading', { name: '整理本周提交周报' })).toHaveCount(1);
  await col.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(col).toHaveCount(0);
});

// The user's bubble must stand out from the dialog plate, and its text must read on it.
test('chat light: the user line bubble reads against the stream', async ({ page }) => {
  await page.goto('main.html#/chat?plugins=all&still=1&theme=light');
  const line = page.locator('[data-kind="me"] [data-bub]').last();
  await line.scrollIntoViewIfNeeded();
  const s = await line.evaluate((el) => {
    const c = getComputedStyle(el);
    const lum = (rgb: string) => {
      const [r, g, b] = (rgb.match(/[\d.]+/g) ?? []).slice(0, 3).map((v) => {
        const x = Number(v) / 255;
        return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: string, b: string) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    // The shared bubble's fill without the game kit (a gradient's stops, else its colour) is what the text sits on.
    const grad = c.backgroundImage.match(/rgb\([^)]*\)/g) ?? [];
    const stops = grad.length > 0 ? grad : [c.backgroundColor];
    const plate = getComputedStyle(el.closest('[aria-label="消息"]')!).backgroundColor;
    return { text: Math.min(...stops.map((x) => contrast(c.color, x))), plate: Math.max(...stops.map((x) => contrast(x, plate))) };
  });
  expect(s.text).toBeGreaterThanOrEqual(4.5);
  expect(s.plate).toBeGreaterThanOrEqual(3);
});

test('1024 ja: a topic search hint wider than its field ends in an ellipsis', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 640 });
  await page.goto('main.html#/chat?plugins=all&still=1&lang=ja');
  const input = page.getByRole('navigation', { name: 'トピック' }).getByRole('textbox');
  await expect(input).toBeVisible();
  const m = await input.evaluate((el: HTMLInputElement) => {
    const s = getComputedStyle(el);
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    return { hint: ctx.measureText(el.placeholder).width, room: el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight), cut: s.textOverflow };
  });
  expect(m.hint).toBeGreaterThan(m.room);
  expect(m.cut).toBe('ellipsis');
});
