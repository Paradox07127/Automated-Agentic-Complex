import { expect, test, type Page } from '@playwright/test';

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

test('menu bar: 显示 on her card shows her while she is hidden, and its X closes on the first click', async ({ page }) => {
  const calls = await recordBridge(page, { 'desktop.onCommand': { kind: 'openConsole' }, 'desktop.onState': desktopState({ hidden: true }) });
  await open(page, {}, '/console');
  const menu = page.getByRole('dialog', { name: 'Agentic Complex 菜单' });
  await menu.getByRole('button', { name: '显示' }).click();
  await expect.poll(() => calls('desktop.action')).toEqual([['show']]);
  await expect(menu).toBeVisible();
  await menu.getByRole('button', { name: '关闭菜单' }).click();
  await expect.poll(() => calls('window.close')).toEqual([[]]);
  await expect(menu).toHaveCount(0);
});
