import { expect, test, type Page } from '@playwright/test';

// Her line in the bubble (`stack.html#/bubble`) from `/feed` `line` events: streaming, cut long lines, error and
// interruption times, the docked subtitle, and the size the page reports.

type Call = { op: string; arg: unknown };
type Anchor = { docked: string | null; side: string; toHead?: { dx: number; dy: number } | null };

/**
 * A native-like `window.agenticComplex` that the test drives: `__line(data)` sends a `/feed` line event; `__calls` records what
 * the page asked native and agentd to do.
 */
async function nativeBridge(page: Page, anchor: Anchor = { docked: null, side: 'left' }) {
  await page.addInitScript((a: Anchor) => {
    const w = window as unknown as Record<string, unknown>;
    const calls: Call[] = [];
    const feed: Array<(e: unknown) => void> = [];
    const none = () => {};
    const once = (v: unknown) => (cb: (x: unknown) => void) => {
      queueMicrotask(() => cb(v));
      return none;
    };
    const list = (subs: Array<(x: never) => void>) => (cb: (x: never) => void) => {
      subs.push(cb);
      return () => subs.splice(subs.indexOf(cb), 1);
    };
    // Anything the bubble page does not use answers with a no-op.
    const noop: unknown = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : noop), apply: () => none });
    const deep = (o: Record<string, unknown>): unknown => new Proxy(o, { get: (t, k: string) => (k in t ? t[k] : noop) });
    let seq = 0;
    w.__calls = calls;
    w.__feedSubscribers = () => feed.length;
    w.__line = (data: Record<string, unknown>) => {
      const e = { event: 'line', id: String(++seq), data: JSON.stringify({ final: false, cancelled: false, error: null, run_id: null, lane: 'character', reason: null, ...data }) };
      feed.forEach((cb) => cb(e));
    };
    w.agenticComplex = deep({
      surface: 'stack',
      capabilities: {},
      app: deep({ runtime: () => Promise.reject(new Error('not_implemented: app.runtime')), onRuntime: () => none }),
      feed: deep({ subscribe: list(feed) }),
      agentd: deep({
        request: async (method: string, path: string, body: unknown) => {
          calls.push({ op: `${method} ${path}`, arg: body });
          return { status: 202, body: {} };
        },
      }),
      window: deep({
        onAnchor: once({ panel: 'bubble', state: a.docked ? 'docked' : 'settled', side: a.side, docked: a.docked, far: false, toHead: a.toHead ?? null, room: { width: 456, height: 820 } }),
        openMain: (route: string) => calls.push({ op: 'window.openMain', arg: route }),
        setContentSize: (size: unknown) => calls.push({ op: 'window.setContentSize', arg: size }),
        setInteractiveRegions: (regions: unknown) => calls.push({ op: 'window.setInteractiveRegions', arg: regions }),
      }),
      desktop: deep({
        onState: once({ character: { id: 'nochar', name: '示例甲' }, avatarHovered: false, pips: { voice: 'off' }, plugins: [] }),
        onPresence: once(null),
        action: async (name: string) => calls.push({ op: 'desktop.action', arg: name }),
      }),
    });
  }, anchor);
  return {
    // The page subscribes to `/feed` in an effect that runs after the bubble root is already attached.
    line: async (data: Record<string, unknown>) => {
      await expect.poll(() => page.evaluate(() => (window as unknown as { __feedSubscribers: () => number }).__feedSubscribers())).toBeGreaterThan(0);
      await page.evaluate((d) => (window as unknown as { __line: (d: unknown) => void }).__line(d), data);
    },
    calls: (op: string) => page.evaluate((o) => (window as unknown as { __calls: Call[] }).__calls.filter((c) => c.op === o).map((c) => c.arg), op),
  };
}

async function openBubble(page: Page) {
  await page.goto('about:blank');
  await page.goto('stack.html#/bubble');
  await expect(page.locator('[data-surface-root="bubble"]')).toBeAttached();
}

const speech = (page: Page) => page.locator('[data-bubble] [data-kind="speech"]');

test('a streaming line shows as streaming until its final', async ({ page }) => {
  const native = await nativeBridge(page);
  await openBubble(page);
  await expect(speech(page)).toHaveCount(0);
  await native.line({ line_id: 't1', text_delta: '我看了你的终端，' });
  await expect(speech(page)).toHaveAttribute('data-phase', 'streaming');
  await native.line({ line_id: 't1', text_delta: '构建失败在第 42 行。' });
  await native.line({ line_id: 't1', text_delta: '', final: true });
  await expect(speech(page)).toHaveAttribute('data-phase', 'linger');
  await expect(speech(page)).toContainText('我看了你的终端，构建失败在第 42 行。');
});

test('docked noroom keeps the bubble', async ({ page }) => {
  const native = await nativeBridge(page, { docked: 'noroom', side: 'corner' });
  await openBubble(page);
  await native.line({ line_id: 'n', text_delta: '放不下也照常显示。' });
  await expect(speech(page)).toBeVisible();
  await expect(page.locator('[data-subtitle]')).toHaveCount(0);
});

test('展开全文 opens her long line whole in the 通讯窗, not the main window', async ({ page }) => {
  const native = await nativeBridge(page);
  await openBubble(page);
  const long = '构建停在第 41 行，那一行少了分号，后面的声明全被吞掉了。'.repeat(6);
  await native.line({ line_id: 'l1', text_delta: long });
  await native.line({ line_id: 'l1', text_delta: '', final: true });
  await page.getByRole('button', { name: '展开全文' }).click();
  const log = page.locator('[data-comm] [data-comm-log]');
  await expect(log).toContainText(long);
  expect(await log.evaluate((el) => el.querySelector('[data-phase]')!.scrollHeight <= el.querySelector('[data-phase]')!.clientHeight + 1)).toBe(true);
  expect(await native.calls('desktop.action')).toEqual(['quickInput']);
  expect(await native.calls('window.openMain')).toEqual([]);
});

test('a short line that a side answer with a long address joins, hovered at either edge: the card widens, its row stays on one line, all inside the panel', async ({ page }) => {
  const long = '旁路会话的回答：https://example.com/a/very/long/path/that/does/not/break/anywhere';
  // Beside her on her left the card keeps to the panel's right edge, with or without a head to point at; on her right, to its left edge.
  const anchors: Anchor[] = [{ docked: null, side: 'left' }, { docked: null, side: 'left', toHead: { dx: 60, dy: 30 } }, { docked: null, side: 'right', toHead: { dx: -60, dy: 30 } }];
  for (const anchor of anchors) {
    const name = `${anchor.side}${anchor.toHead ? ' toward her head' : ''}`;
    const p = await page.context().newPage();
    const native = await nativeBridge(p, anchor);
    await openBubble(p);
    const card = p.locator('[data-bubble]');
    const inside = async (what: string) => {
      await card.hover();
      await expect(card.getByRole('button', { name: '减少此类提示', exact: true })).toBeVisible();
      const panel = ((await native.calls('window.setContentSize')) as { width: number; height: number }[]).at(-1)!;
      const at = await p.locator('[data-surface-root="bubble"]').evaluate((root) => {
        const shown = [...root.querySelectorAll('*')].filter((el) => !(el instanceof SVGElement) && getComputedStyle(el).visibility !== 'hidden' && el.getBoundingClientRect().width > 0);
        const rects = shown.map((el) => el.getBoundingClientRect());
        const buttons = [...root.querySelectorAll('[data-bubble-acts] button')].map((b) => b.getBoundingClientRect());
        const row = { left: Math.min(...buttons.map((r) => r.left)), right: Math.max(...buttons.map((r) => r.right)) };
        return { left: Math.min(...rects.map((r) => r.left)), right: Math.max(...rects.map((r) => r.right)), bottom: Math.max(...rects.map((r) => r.bottom)), rows: new Set(buttons.map((r) => r.top)).size, row };
      });
      expect(at.rows, what).toBe(1);
      // The row keeps within the cards' column, off the panel's 16 px side margins (BubbleRoot's PAD_X).
      expect(at.row.left, what).toBeGreaterThanOrEqual(16);
      expect(at.row.right, what).toBeLessThanOrEqual(panel.width - 16);
      expect(at.left, what).toBeGreaterThanOrEqual(0);
      expect(at.right, what).toBeLessThanOrEqual(panel.width);
      expect(at.bottom, what).toBeLessThanOrEqual(panel.height);
    };
    await native.line({ line_id: 'short', text_delta: '好的。', final: true, reason: { code: 'idle' } });
    await expect(card).toBeVisible();
    await inside(`${name}, alone`);
    await native.line({ line_id: 'side', lane: 'side', text_delta: long, final: true });
    await expect(card).toContainText('example.com');
    await expect.poll(() => card.evaluate((el) => el.getBoundingClientRect().width), name).toBe(320);
    await inside(`${name}, with the side answer`);    await p.close();
  }
});
