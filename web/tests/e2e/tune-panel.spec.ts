import { expect, test, type Page } from '@playwright/test';

// 控制台 on its own console panel. Demo states run on the fake bridge; the wiring tests swap in a bridge that records
// every call, so each control is checked against the op it sends.

type Call = { op: string; args: unknown[] };

async function open(page: Page, params: Record<string, string>, path = '/console') {
  await page.goto('about:blank');
  await page.goto(`stack.html#${path}?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

/**
 * Installs `window.agenticComplex` as a recorder: subscriptions get the fixture under their op name once, every other op
 * resolves to its fixture (or null). Returns a reader for the calls of one op.
 */
async function recordBridge(page: Page, fx: Record<string, unknown>) {
  await page.addInitScript((fixtures: Record<string, unknown>) => {
    const w = window as unknown as { __calls: Call[]; agenticComplex: unknown };
    w.__calls = [];
    const make = (path: string[]): unknown =>
      new Proxy(function () {}, {
        get: (_t, key) => (key === 'then' ? undefined : make([...path, String(key)])),
        apply: (_t, _self, args: unknown[]) => {
          const op = path.join('.');
          w.__calls.push({ op, args: JSON.parse(JSON.stringify(args.filter((a) => typeof a !== 'function'))) as unknown[] });
          if (op === 'feed.subscribe' || /^on[A-Z]/.test(path[path.length - 1] ?? '')) {
            const cb = args[0] as (v: unknown) => void;
            if (op in fixtures) queueMicrotask(() => cb(fixtures[op]));
            return () => {};
          }
          return Promise.resolve(fixtures[op] ?? null);
        },
      });
    w.agenticComplex = make([]);
  }, fx);
  return async (op: string) => {
    const calls = await page.evaluate(() => (window as unknown as { __calls: Call[] }).__calls);
    return calls.filter((c) => c.op === op).map((c) => c.args);
  };
}

const proc = (state: string) => ({ state, pid: state === 'running' ? 1 : null });

function desktopState(o: { hidden?: boolean; agentd?: string } = {}) {
  return {
    hidden: o.hidden ?? false,
    clickThroughAll: false,
    freeRoam: false,
    quietUntil: null,
    dock: { open: false, side: 'right', compact: false },
    character: { id: 'si', name: '示例乙' },
    characters: [{ id: 'si', name: '示例乙' }],
    screens: [],
    hotkeys: { hk_quick: '⌃Space', hk_look: '⌃⌥L', hk_hide: '⌃⌥H' },
    pips: { agentd: proc(o.agentd ?? 'running'), avatar: proc('running'), voice: 'on' },
    computerUseActive: false,
    plugins: ['light_ai'],
  };
}

const session = (id: string, title: string, state: string) => ({ id, backend: 'codex', title, state, updated_at: 1_790_000_000 });
const CONSOLE_PRESENCE = {
  role: { state: 'running_tool', activity: '在跑' },
  sessions: [session('s1', '修 HostLink', 'running'), session('s2', '周报', 'awaiting_approval'), session('s3', '换装测试', 'error')],
  additional_sessions: 1,
  pending: { approvals: [{ id: 'a1' }, { id: 'a2' }], approvals_more: 0, questions: [{ id: 'q1' }], questions_more: 0 },
};

test('menu bar: pending approvals, questions and reviews lead to the 每日简报 switch while only AI 对话 runs', async ({ page }) => {
  const calls = await recordBridge(page, { 'desktop.onCommand': { kind: 'openConsole' }, 'desktop.onState': desktopState(), 'desktop.onPresence': CONSOLE_PRESENCE });
  await open(page, {}, '/console');
  await page.locator('[data-sec="waiting"]').getByRole('button', { name: /3 项待处理/ }).click();
  await expect.poll(() => calls('window.openMain')).toEqual([['/settings?group=privacy&item=plugins.daily_brief&focus=set-plugins.daily_brief&still=1']]);
  await expect.poll(() => calls('desktop.action')).toEqual([]);
  await expect(page.locator('[data-slot="console"]')).toHaveCount(0);
});

test('menu bar: unread announcements open their task, and 全部已读 marks them read', async ({ page }) => {
  const calls = await recordBridge(page, { 'desktop.onCommand': { kind: 'openConsole' }, 'desktop.onState': desktopState(),
    'desktop.onRecent': [{ id: 'announce-41', text: '周报写完了', time: '14:02', unread: true }, { id: 'announce-40', text: '旧的', time: '13:00', unread: false }] });
  await open(page, {}, '/console');
  const menu = page.getByRole('dialog', { name: 'Agentic Complex 菜单' });
  await menu.getByRole('button', { name: '全部已读' }).click();
  await expect.poll(() => calls('desktop.markAllRead')).toEqual([[]]);
  await menu.getByRole('button', { name: /周报写完了/ }).click();
  await expect.poll(() => calls('desktop.openAnnouncement')).toEqual([['announce-41']]);
  await expect(menu).toHaveCount(0);
});

test('menu bar: 显示 on her card shows her while she is hidden, and its X closes on the first click', async ({ page }) => {
  const calls = await recordBridge(page, { 'desktop.onCommand': { kind: 'openConsole' }, 'desktop.onState': desktopState({ hidden: true }) });
  await open(page, {}, '/console');
  const menu = page.getByRole('dialog', { name: 'Agentic Complex 菜单' });
  await expect(menu.getByRole('group', { name: '常用入口' }).getByRole('button')).toHaveCount(3);
  await menu.getByRole('button', { name: '显示' }).click();
  await expect.poll(() => calls('desktop.action')).toEqual([['show']]);
  await expect(menu).toBeVisible();
  await menu.getByRole('button', { name: '关闭菜单' }).click();
  await expect.poll(() => calls('window.close')).toEqual([[]]);
  await expect(menu).toHaveCount(0);
});

test('menu bar: Escape closes before any control has focus', async ({ page }) => {
  const calls = await recordBridge(page, { 'desktop.onCommand': { kind: 'openConsole' } });
  await open(page, {}, '/console');
  const menu = page.getByRole('dialog', { name: 'Agentic Complex 菜单' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect.poll(() => calls('window.close')).toEqual([[]]);
  await expect(menu).toHaveCount(0);
});
