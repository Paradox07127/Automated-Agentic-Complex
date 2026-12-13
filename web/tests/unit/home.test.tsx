// 主页：手表菜单的按键取自路由表，圆盘取自每日简报的待处理和今日任务，每个可点元素跳到对应页面或位置。
import { RIGHT as RIGHT_SPECS } from '../../src/pages/home/rightKeys';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { rereadOnCharacterSwitch } from '../../src/data/characterSwitch';
import { createQueryClient } from '../../src/data/queryClient';
import i18next from '../../src/i18n';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A2, A3, S_9A41 } from '../../src/mock/fixtures/ids';
import { Disc } from '../../src/pages/home/Disc';
import { BANNER, BAR_SLOTS, CARD, CLOSE, COUNTERS, leftTiles, listKey, QUIT, STAGE, TOP_ICON, type Box } from '../../src/pages/home/geometry';
import { HomePage } from '../../src/pages/home/Page';
import { setDevMode } from '../../src/shell/devMode';
import { OPEN_PALETTE } from '../../src/shell/Layout';
import { pageRoutes } from '../../src/shell/registry';
import { NewsBanner } from '../../src/ui/game';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '';
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  window.location.hash = '';
});

function mount(search = '', still = true) {
  const root = createRootRoute({ component: HomePage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=${still ? 1 : 0}${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

/** `mount` with every fake bridge read answered: they settle on promises and react-query's zero-delay timers, which a
 *  fake clock runs at once. Timers the page armed meanwhile (banner turn, clock) are dropped. */
async function mountRead(search = '') {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    const client = mount(search);
    await act(() => vi.advanceTimersByTimeAsync(100));
    return client;
  } finally {
    vi.useRealTimers();
  }
}

const title = (id: string) => pageRoutes.find((r) => r.id === id)!.title;
/** The overview's reads the home page made for 待处理, 在做 and the today card. */
const TODAY_READS = ['/agent/snapshot', '/sessions', '/agent/runs', '/trace/turns', '/day/segments', '/episodes', '/trace/decisions'];
const names = (group: HTMLElement) => within(group).getAllByRole('button').map((b) => b.getAttribute('aria-label'));
/** The left keys. */
const LEFT = (...ids: string[]) => ids.map(title);
const ACTIONS = ['搜索', '快速输入', '屏幕识读', '停止语音'];
/** The right-hand list with every plug-in on, outside 开发者模式. */
const RIGHT = [...ACTIONS, '定时', '档案', '回顾', '外观', '动作', 'MMD', '当日动态', '时间', '能力', '感知'];
/** Appended in 开发者模式. */
const RIGHT_DEV = ['诊断', '对话轮次', '日志', '管线'];
/** `list` with the keys of switched-off plug-ins moved to its end, as the home lists them. */
const offLast = (list: string[], off: string[]) => [...list.filter((n) => !off.includes(n)), ...list.filter((n) => off.includes(n))];
/** The keys each default-off plug-in owns. */
const OWNED = { personal_agent: ['定时'], screen_reading: ['屏幕识读'], screen_awareness: ['回顾', '时间'], daily_brief: ['当日动态'] };

describe('home tiles', () => {
  it('names each right-hand key in at most four characters, all a square key holds', () => {
    expect(RIGHT_SPECS.filter((k) => [...k.title].length > 4).map((k) => k.title)).toEqual([]);
  });

  it('names the 动作 key as the character page heads the pane it opens', () => {
    const motions = RIGHT_SPECS.find((k) => k.id === 'motions')!;
    expect(motions.to).toEqual({ page: 'character', pane: 'motion' });
    expect(motions.title).toBe(i18next.t('common:nav.motions'));
  });


  it('names the keys by the registry and lists devOnly pages only in 开发者模式', async () => {
    setDevMode(true);
    mount();
    expect(names(await screen.findByRole('group', { name: '主要页面' }))).toEqual(LEFT('character', 'chat', 'memory', 'tasks'));
    expect(names(screen.getByRole('group', { name: '工具' }))).toEqual([...RIGHT, ...RIGHT_DEV]);
    // Key hints stay in the DOM; html[data-keys] only shows them.
    expect(within(screen.getByRole('group', { name: '主要页面' })).getByRole('button', { name: '对话' }).textContent).toContain('⌘2');
    cleanup();
    setDevMode(false);
    mount();
    expect(names(await screen.findByRole('group', { name: '工具' }))).toEqual(RIGHT);
  });

  it('spells the key hints Ctrl on the Windows shell', async () => {
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), platform: 'windows' };
    try {
      mount();
      const main = await screen.findByRole('group', { name: '主要页面' });
      expect(within(main).getByRole('button', { name: '对话' }).textContent).toContain('Ctrl+2');
      expect(within(screen.getByRole('group', { name: '工具' })).getByRole('button', { name: '搜索' }).textContent).toContain('Ctrl+K');
      expect(document.body.textContent).not.toMatch(/[⌘⌃⌥⇧]/);
    } finally {
      delete window.agenticComplex;
    }
  });

  it('writes each key name under its icon', async () => {
    mount();
    const keys = [...within(await screen.findByRole('group', { name: '工具' })).getAllByRole('button'), ...within(screen.getByRole('group', { name: '主要页面' })).getAllByRole('button')];
    for (const b of keys) expect(b.textContent).toContain(b.getAttribute('aria-label'));
  });

  it('jumps to each page and opens the palette; tasks are told in the chat, so there is no 派发任务 key', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '记忆' }));
    expect(window.location.hash).toMatch(/^#\/memory\?/);
    fireEvent.click(screen.getByRole('button', { name: '任务' }));
    expect(window.location.hash).toMatch(/^#\/tasks\?/);
    fireEvent.click(screen.getByRole('button', { name: title('settings') }));
    expect(window.location.hash).toMatch(/^#\/settings\?/);
    fireEvent.click(screen.getByRole('button', { name: /^角色：/ }));
    expect(window.location.hash).toMatch(/^#\/character\?/);
    fireEvent.click(screen.getByRole('button', { name: '打开对话' }));
    expect(window.location.hash).toMatch(/^#\/chat\?/);
    fireEvent.click(screen.getByRole('button', { name: title('diag') }));
    expect(window.location.hash).toMatch(/^#\/diag\?/);
    expect(screen.queryByRole('button', { name: '派发任务' })).toBeNull();
    const open = vi.fn();
    window.addEventListener(OPEN_PALETTE, open);
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    window.removeEventListener(OPEN_PALETTE, open);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('keeps every clickable element a named button', async () => {
    mount();
    await screen.findByRole('group', { name: '工具' });
    for (const b of document.querySelectorAll('[data-page="home"] button')) expect(b.getAttribute('aria-label') || b.textContent?.trim(), b.outerHTML.slice(0, 80)).toBeTruthy();
  });
});

describe('home disc', () => {
  it('counts 待处理 and 在做, lands them on 每日简报 and puts the first waiting item on the disc', async () => {
    await mountRead();
    const pending = screen.getByRole('button', { name: /^另有 \d+ 项$/ });
    const n = Number(screen.getByRole('radio', { name: /^待处理/ }).textContent!.match(/\d+$/)![0]);
    expect(n).toBeGreaterThan(0);
    fireEvent.click(pending);
    expect(window.location.hash).toMatch(/^#\/overview\?.*focus=pending/);
    expect(screen.getByRole('img', { name: /^今日运行 成功 \d+ \/ \d+$/ })).toBeTruthy();
    for (const name of [title('overview')]) {
      window.location.hash = '';
      fireEvent.click(screen.getByRole('button', { name }));
      expect(window.location.hash).toMatch(/^#\/overview\?/);
    }
    const disc = screen.getByRole('region', { name: '待处理' });
    expect(within(disc).getByRole('button', { name: `另有 ${n - 1} 项` })).toBeTruthy();
    const first = within(disc).getByRole('group', { name: /^(审批|提问|复核)：/ });
    fireEvent.click(within(first).getAllByRole('button')[0]!);
    expect(window.location.hash).toMatch(/^#\/overview\?sel=([^&]+)&focus=item-\1/);
  });

  it('mounts fresh buttons for a new first request, so a press begun on A never approves B', () => {
    const a = pick(APPROVALS, A2);
    const b = { ...pick(APPROVALS, A3), dangerous: false };
    const act = { onApprove: vi.fn(async () => {}), onAnswer: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    const props = { title: '圆盘', report: null, running: null, act, go: vi.fn() };
    const { rerender } = render(<Disc {...props} urgent={[a]} />);
    const approve = screen.getByRole('button', { name: '批准' });
    fireEvent.pointerDown(approve);
    fireEvent.mouseDown(approve);
    rerender(<Disc {...props} urgent={[b]} />);
    fireEvent.click(approve);
    expect(act.onApprove).not.toHaveBeenCalledWith(b, expect.anything());
  });

  it('sends one decision per request while its reply is out', () => {
    const a = pick(APPROVALS, A2);
    const act = { onApprove: vi.fn(() => new Promise<void>(() => {})), onAnswer: vi.fn(async () => {}), onReply: vi.fn(async () => {}) };
    render(<Disc title="圆盘" urgent={[a]} report={null} running={null} act={act} go={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    expect(act.onApprove).toHaveBeenCalledTimes(1);
  });

  it('puts the next reminder on the banner and lands it on 每日简报 at the reminders', async () => {
    await mountRead();
    const banner = screen.getByRole('button', { name: /^提醒：.+ \S+$/ });
    fireEvent.click(banner);
    expect(window.location.hash).toMatch(/^#\/overview\?.*focus=reminders/);
  });

  it('puts only a delivery made today on the banner', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    let shift = 0;
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      // A copy: the fake bridge hands out its shared fixtures.
      const r = structuredClone(await real(method, path, body)) as { status: number; body: { deliveries?: { deliveries: Array<{ produced_at: number }> } } };
      if (path.startsWith('/agent/snapshot')) for (const d of r.body.deliveries?.deliveries ?? []) d.produced_at -= shift;
      return r as never;
    });
    await mountRead();
    const named = () => screen.queryAllByRole('button').some((b) => /^交付：/.test(b.getAttribute('aria-label') ?? ''));
    screen.getByRole('button', { name: /^提醒：/ });
    // Step the banner to its second item when it has one.
    for (const b of screen.queryAllByRole('button', { name: '下一条' })) fireEvent.click(b);
    expect(named()).toBe(true);
    cleanup();
    shift = 86_400;
    await mountRead();
    screen.getByRole('button', { name: /^提醒：/ });
    for (const b of screen.queryAllByRole('button', { name: '下一条' })) fireEvent.click(b);
    expect(named()).toBe(false);
  });

  it('turns the disc to 在做 and lists what runs, with no 今日 page: the counts are on 每日简报', async () => {
    await mountRead();
    const tabs = screen.getByRole('radiogroup', { name: '圆盘' });
    expect(within(tabs).getAllByRole('radio').map((t) => t.textContent?.replace(/ \d+/g, ''))).toEqual(['待处理', '进行中']);
    fireEvent.click(within(tabs).getByRole('radio', { name: /^进行中/ }));
    const running = screen.getByRole('group', { name: '进行中' });
    expect(within(running).getAllByRole('button', { name: /^(对话|任务|智能体)/ }).length).toBeGreaterThan(0);
  });

  it('switches to the terminal of an external coding session in 在做, which the tasks page does not list', async () => {
    const jump = vi.spyOn(getBridge().open, 'jumpToSession');
    await mountRead();
    const tabs = screen.getByRole('radiogroup', { name: '圆盘' });
    fireEvent.click(within(tabs).getByRole('radio', { name: /^进行中/ }));
    const running = screen.getByRole('group', { name: '进行中' });
    for (const b of within(running).getAllByRole('button', { name: /^智能体/ })) fireEvent.click(b);
    expect(jump.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining([S_9A41]));
    expect(window.location.hash).not.toContain('ext');
  });

  it('turns the disc page by a sideways drag or trackpad swipe and ignores a vertical drag', async () => {
    await mountRead();
    screen.getByRole('radiogroup', { name: '圆盘' });
    const page = () => screen.getByRole('group', { name: /^(待处理|进行中)$/ }).getAttribute('aria-label');
    expect(page()).toBe('待处理');
    fireEvent.pointerDown(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { clientX: 200, clientY: 20 });
    expect(page()).toBe('待处理');
    fireEvent.pointerDown(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { clientX: 120, clientY: 110 });
    expect(page()).toBe('进行中');
    fireEvent.pointerDown(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { clientX: 200, clientY: 100 });
    expect(page()).toBe('待处理');
    fireEvent.wheel(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { deltaX: 60, deltaY: 2 });
    expect(page()).toBe('进行中');
  });

  it('keeps a swipe from pressing the button it starts on, turns on a release outside the panel and lets slow wheel jitter fade', async () => {
    await mountRead();
    screen.getByRole('radiogroup', { name: '圆盘' });
    const page = () => screen.getByRole('group', { name: /^(待处理|进行中)$/ }).getAttribute('aria-label');
    const more = await screen.findByRole('button', { name: /^另有 \d+ 项$/ });
    window.location.hash = '';
    // Right from the first page: no page before it, and the click that ends the drag must not land.
    fireEvent.pointerDown(more, { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(more, { clientX: 200, clientY: 100 });
    fireEvent.click(more);
    expect(window.location.hash).toBe('');
    expect(page()).toBe('待处理');
    // A plain click still works.
    fireEvent.pointerDown(more, { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(more, { clientX: 101, clientY: 100 });
    fireEvent.click(more);
    expect(window.location.hash).toMatch(/^#\/overview\?/);
    fireEvent.pointerDown(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(document.body, { clientX: 100, clientY: 100 });
    expect(page()).toBe('进行中');
    // Two small sideways nudges far apart in time are not one swipe.
    // jsdom stamps an event with Date.now().
    const at = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fireEvent.wheel(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { deltaX: 25, deltaY: 0 });
    at.mockReturnValue(1_002_000);
    fireEvent.wheel(screen.getByRole('group', { name: /^(待处理|进行中)$/ }), { deltaX: 25, deltaY: 0 });
    expect(page()).toBe('进行中');
  });

  it('steps the banner by its arrows, names the shell components with their state and closes the window', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await mountRead();
    const first = screen.getByRole('button', { name: /^(提醒|交付)：/ });
    const label = first.getAttribute('aria-label');
    fireEvent.click(screen.getByRole('button', { name: '下一条' }));
    expect(screen.getByRole('button', { name: /^(提醒|交付)：/ }).getAttribute('aria-label')).not.toBe(label);
    fireEvent.click(screen.getByRole('button', { name: '上一条' }));
    expect(screen.getByRole('button', { name: /^(提醒|交付)：/ }).getAttribute('aria-label')).toBe(label);
    const status = await screen.findByRole('group', { name: '组件状态' });
    expect(status.textContent).toMatch(/^后台.+角色.+语音/);
    expect(status.querySelectorAll('[data-stub="StatusLamp"][data-size="sm"]').length).toBe(3);
    fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
    expect(close).toHaveBeenCalledOnce();
  });

  it('puts the outfit she wears and the renderer frame rate on the character card', async () => {
    const b = getBridge();
    vi.spyOn(b.character, 'list').mockResolvedValue([
      { id: 'si', name: '祀', en: 'SI', active: true, voice: true, appearances: [{ id: 'daily', name: '日常', desc: '' }, { id: 'uniform', name: '制服', desc: '' }] },
    ]);
    vi.spyOn(b.avatar, 'state').mockResolvedValue({ ...(await b.avatar.state()), appearanceId: 'uniform' });
    vi.spyOn(b.avatar, 'onStats').mockImplementation((cb) => {
      queueMicrotask(() => cb({ fps: 59.6, frameMs: 16.8, cpuPercent: 10 }));
      return () => {};
    });
    mount();
    const card = await screen.findByRole('button', { name: /^角色：/ });
    await vi.waitFor(() => expect(card.textContent).toMatch(/制服.*60 FPS/));
    // The frame rate is a developer reading: outside 开发者模式 the card keeps the outfit alone.
    cleanup();
    setDevMode(false);
    mount();
    const plain = await screen.findByRole('button', { name: /^角色：/ });
    await vi.waitFor(() => expect(plain.textContent).toContain('制服'));
    expect(plain.textContent).not.toContain('FPS');
  });

  it('counts no failed run as done on the task plaque, and shows no plaque before the runs are read', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    const read = async () => screen.getByRole('img', { name: /^今日运行 成功 \d+ \/ \d+$/ }).getAttribute('aria-label')!.match(/(\d+) \/ (\d+)$/)!.slice(1).map(Number);
    await mountRead();
    const [done, total] = await read();
    expect(done).toBeGreaterThan(0);
    cleanup();
    const failing = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      // A copy: the fake bridge hands out its shared fixtures.
      const r = structuredClone(await real(method, path, body)) as { status: number; body: { runs?: Array<{ ended_at: number | null; state: string }> } };
      if (path.startsWith('/agent/runs')) for (const run of r.body.runs ?? []) if (run.ended_at != null) run.state = 'failed';
      return r as never;
    });
    await mountRead();
    expect(await read()).toEqual([0, total]);
    cleanup();
    failing.mockRestore();
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      path.startsWith('/agent/runs') ? new Promise<never>(() => {}) : await real(method, path, body),
    );
    await mountRead();
    screen.getByRole('region', { name: '待处理' });
    expect(screen.queryByRole('img', { name: /^今日运行/ })).toBeNull();
  });

  it('shows no plaque while reading and zeros on an empty day', async () => {
    mount('&state=loading');
    expect(await screen.findAllByRole('region', { name: '待处理' })).toHaveLength(1);
    expect(screen.queryByRole('img', { name: /^今日运行/ })).toBeNull();
    expect(screen.getByText('读取中')).toBeTruthy();
    cleanup();
    await mountRead('&state=empty');
    expect(screen.getAllByRole('region', { name: '待处理' })).toHaveLength(1);
    expect(await screen.findByRole('img', { name: '今日运行 成功 0 / 0' })).toBeTruthy();
    expect(screen.queryAllByRole('group', { name: /^(审批|提问|复核)：/ })).toEqual([]);
    expect(screen.getByText('当前无待处理事项')).toBeTruthy();
  });
});

describe('home banner turning', () => {
  afterEach(() => vi.useRealTimers());

  it('does not turn under a press, so the click opens the item pressed; the full wait starts again once it is let go', () => {
    vi.useFakeTimers();
    const first = vi.fn();
    const second = vi.fn();
    const items = [
      { kind: '提醒', title: '交房租', at: '09:00', go: first },
      { kind: '交付', title: '周报', at: '10:00', go: second },
    ];
    render(<NewsBanner box={{ width: 300, height: 80 }} items={items} />);
    const banner = () => screen.getByRole('button', { name: /^(提醒|交付)：/ });
    fireEvent.pointerDown(banner());
    act(() => vi.advanceTimersByTime(6000));
    fireEvent.pointerUp(banner());
    fireEvent.click(banner());
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    fireEvent.blur(banner());
    act(() => vi.advanceTimersByTime(5999));
    expect(banner().getAttribute('aria-label')).toMatch(/^提醒：/);
    act(() => vi.advanceTimersByTime(1));
    expect(banner().getAttribute('aria-label')).toMatch(/^交付：/);
  });

  it('does not turn by itself under reduced motion', () => {
    vi.useFakeTimers();
    document.documentElement.setAttribute('data-reduce-motion', '');
    try {
      const items = [
        { kind: '提醒', title: '交房租', at: '09:00', go: () => undefined },
        { kind: '交付', title: '周报', at: '10:00', go: () => undefined },
      ];
      render(<NewsBanner box={{ width: 300, height: 80 }} items={items} />);
      act(() => vi.advanceTimersByTime(6000));
      expect(screen.getByRole('button', { name: /^(提醒|交付)：/ }).getAttribute('aria-label')).toMatch(/^提醒：/);
    } finally {
      document.documentElement.removeAttribute('data-reduce-motion');
    }
  });
});

describe('home quit', () => {
  it('quits only after 退出 in its confirm, and 取消 keeps the app', async () => {
    mount();
    const action = vi.spyOn(getBridge().app, 'action');
    const key = await screen.findByRole('button', { name: '退出 Agentic Complex' });
    await act(async () => void fireEvent.click(key));
    const dialog = screen.getByRole('dialog', { name: '退出 Agentic Complex' });
    await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '取消' })));
    expect(screen.queryByRole('dialog', { name: '退出 Agentic Complex' })).toBeNull();
    expect(action).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(key));
    await act(async () => void fireEvent.click(within(screen.getByRole('dialog', { name: '退出 Agentic Complex' })).getByRole('button', { name: '退出' })));
    expect(action).toHaveBeenCalledWith('quit');
  });
});

describe('home geometry', () => {
  const boxes = (): Array<[string, Box]> => [
    ...leftTiles(4).map((k, i): [string, Box] => [`left ${i}`, k.box]),
    ...Array.from({ length: 10 }, (_, i): [string, Box] => [`right ${i}`, listKey(i, 0).box]),
    ['top', TOP_ICON],
    ['card', CARD],
    ...BAR_SLOTS.map((k, i): [string, Box] => [`slot ${i}`, k.box]),
    ['counters', COUNTERS],
    ['quit', QUIT],
    ['close', CLOSE],
    ['banner', BANNER],
  ];

  it('keeps the keys, the top icons, the character card, the bar slots, the clock strip and the banner on the stage', () => {
    for (const [, b] of boxes()) {
      expect(b.left).toBeGreaterThanOrEqual(0);
      expect(b.top).toBeGreaterThanOrEqual(0);
      expect(b.left + b.width).toBeLessThanOrEqual(STAGE.w);
      expect(b.top + b.height).toBeLessThanOrEqual(STAGE.h);
    }
  });

  it('lets no two of them overlap, and keeps the outline of each left key inside its box', () => {
    const all = boxes().filter(([name]) => !name.startsWith('slot'));
    const hit = (a: Box, b: Box) => a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
    const overlaps = all.flatMap(([n, a], i) => all.slice(i + 1).filter(([, b]) => hit(a, b)).map(([m]) => `${n} × ${m}`));
    expect(overlaps).toEqual([]);
    for (const k of leftTiles(4)) {
      for (const [x, y] of k.pts) {
        expect(x).toBeGreaterThanOrEqual(-0.1);
        expect(y).toBeGreaterThanOrEqual(-0.1);
        expect(x).toBeLessThanOrEqual(k.box.width + 0.1);
        expect(y).toBeLessThanOrEqual(k.box.height + 0.1);
      }
    }
  });
});

describe('home fit', () => {
  function sized(width: number, height: number) {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
    mount();
  }
  const scale = () => Number((document.querySelector('[data-page="home"] > div:last-child') as HTMLElement).style.getPropertyValue('--k'));

  afterEach(() => vi.unstubAllGlobals());

  it('stops shrinking where the stage 12px text would render under 11px', async () => {
    sized(876, 600);
    await screen.findByRole('group', { name: '主要页面' });
    expect(scale() * 12).toBeGreaterThanOrEqual(11);
  });
});

describe('home with the plug-ins at their defaults', () => {
  beforeEach(() => {
    pluginsReset();
    setDevMode(false);
  });

  it('keeps every action key, moves 定时 and 屏幕识读 locked to the list end where they open their switches, draws the 任务 key locked, and leaves out 待处理, the banner and the report', async () => {
    mount();
    const main = await screen.findByRole('group', { name: '主要页面' });
    expect(names(main)).toEqual(LEFT('character', 'chat', 'memory', 'tasks'));
    const placed = [...main.querySelectorAll<HTMLElement>('[data-stub="WatchKey"]')].map((s) => [s.style.left, s.style.top]);
    expect(placed).toEqual(leftTiles(4).map((k) => [`${k.box.left}px`, `${k.box.top}px`]));
    expect(names(screen.getByRole('group', { name: '工具' }))).toEqual(offLast(RIGHT, Object.values(OWNED).flat()));
    for (const name of ['定时', '屏幕识读']) {
      const b = screen.getByRole('button', { name });
      expect(b.hasAttribute('disabled'), name).toBe(false);
      expect(b.hasAttribute('data-dormant'), name).toBe(true);
      expect(b.querySelector('[data-icon="lock"]'), name).toBeTruthy();
      expect(b.getAttribute('aria-description'), name).toMatch(/^已关闭：请在设置中开启/);
    }
    fireEvent.click(screen.getByRole('button', { name: '定时' }));
    expect(window.location.hash).toMatch(/^#\/settings\?group=perm&item=plugins\.personal_agent/);
    window.location.hash = '';
    expect(screen.getByRole('button', { name: title('settings') })).toBeTruthy();
    for (const gone of [/^待处理/, /^提醒：/, /^交付：/, '没有新消息', /^今日任务/]) expect(screen.queryByRole('button', { name: gone })).toBeNull();
    expect(screen.getByRole('button', { name: '打开对话' })).toBeTruthy();
  });

  it('with both chat plug-ins off draws the bar\'s 打开对话 locked, as the 对话 key, and sends it to the AI 对话 switch', async () => {
    setPlugins({ [pluginKey('light_ai')]: false, [pluginKey('harness_bridge')]: false });
    mount();
    const main = await screen.findByRole('group', { name: '主要页面' });
    expect(within(main).getByRole('button', { name: title('chat') }).hasAttribute('data-dormant')).toBe(true);
    const bar = document.querySelector('[data-page="home"] [data-g="hudBar"]') as HTMLElement;
    const talk = within(bar).getByRole('button', { name: '打开对话' });
    expect(talk.hasAttribute('data-dormant')).toBe(true);
    expect(talk.querySelector('[data-icon="lock"]')).toBeTruthy();
    expect(talk.getAttribute('aria-description')).toBe('已关闭：请在设置中开启「AI 对话」');
    fireEvent.click(talk);
    expect(window.location.hash).toMatch(/^#\/settings\?group=kernel&item=plugins\.light_ai/);
  });

  it('with 每日简报 off opens on no 已关闭 block or mark: the disc shows her state alone, and the bar keeps 每日简报 locked by 打开对话', async () => {
    mount();
    const main = await screen.findByRole('group', { name: '主要页面' });
    expect(document.querySelector('[data-page="home"] [data-stub="PowerState"]')).toBeNull();
    expect(main.querySelector('[data-stub="PowerMark"]')).toBeNull();
    for (const gone of ['提醒', '待处理 已关闭']) expect(screen.queryByRole('button', { name: gone })).toBeNull();
    const bar = document.querySelector('[data-page="home"] [data-g="hudBar"]') as HTMLElement;
    const [talk, brief] = within(bar).getAllByRole('button');
    expect([talk, brief].map((b) => b!.textContent)).toEqual(['打开对话', title('overview')]);
    expect(talk!.hasAttribute('data-dormant')).toBe(false);
    expect(brief!.hasAttribute('data-dormant')).toBe(true);
    expect(brief!.querySelector('[data-icon="lock"]')).toBeTruthy();
    expect(brief!.getAttribute('aria-description')).toMatch(/^已关闭：请在设置中开启/);
    fireEvent.click(talk!);
    expect(window.location.hash).toMatch(/^#\/chat\?/);
    fireEvent.click(brief!);
    expect(window.location.hash).toMatch(/^#\/settings\?group=privacy&item=plugins\.daily_brief/);
    const disc = screen.getByRole('region', { name: '现在' });
    await vi.waitFor(() => expect(disc.textContent).toBe('坐姿待机 │ 心情低落'));
    expect(disc.querySelector('time')).toBeNull();
  });

  it('sends none of the today reads with 日报与简报 off, and 后台 reads /health, not them', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    const paths: string[] = [];
    // As agentd: a plug-in's routes answer 409 plugin_off while it is off; /agent/snapshot stands for the overview's reads.
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      paths.push(path.split('?')[0]!);
      return (TODAY_READS.includes(path.split('?')[0]!) ? { status: 409, body: { error: 'plugin_off' } } : await real(method, path, body)) as never;
    });
    mount();
    const status = await screen.findByRole('group', { name: '组件状态' });
    await vi.waitFor(() => expect(status.textContent).toMatch(/^后台运行中/));
    expect(paths).toContain('/health');
    expect(paths.filter((p) => TODAY_READS.includes(p))).toEqual([]);
    expect(within(status).queryByText('读取失败')).toBeNull();
  });

  it('says the connection once, on 后台: a failed read shows there and the clock carries only the time and date', async () => {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) =>
      (path.split('?')[0] === '/health' ? { status: 503, body: { error: 'down' } } : await real(method, path, body)) as never,
    );
    mount();
    const status = await screen.findByRole('group', { name: '组件状态' });
    await vi.waitFor(() => expect(status.textContent).toMatch(/^后台读取失败/));
    const clock = screen.getByRole('group', { name: '时钟' });
    for (const word of ['已连接', '读取中', '读取失败']) expect(within(clock).queryByText(word)).toBeNull();
  });

  it('draws the 任务 key locked on the 派发任务与定时任务 switch while it and 每日简报 are off; with 每日简报 on it carries no mark and opens 每日简报; with 派发任务与定时任务 on it opens 任务', async () => {
    mount();
    const locked = await screen.findByRole('group', { name: '主要页面' });
    expect(names(locked)).toEqual(LEFT('character', 'chat', 'memory', 'tasks'));
    const tasks = within(locked).getByRole('button', { name: title('tasks') });
    expect(tasks.hasAttribute('data-dormant')).toBe(true);
    expect(tasks.querySelector('[data-icon="lock"]')).toBeTruthy();
    fireEvent.click(tasks);
    expect(window.location.hash).toMatch(/^#\/settings\?group=perm&item=plugins\.personal_agent/);
    window.location.hash = '';
    cleanup();
    pluginsOn('daily_brief');
    mount();
    const main = await screen.findByRole('group', { name: '主要页面' });
    const key = within(main).getByRole('button', { name: title('tasks') });
    expect(key.hasAttribute('disabled')).toBe(false);
    expect(key.querySelector('[data-stub="PowerMark"]')).toBeNull();
    expect(key.hasAttribute('data-dormant')).toBe(false);
    fireEvent.click(key);
    expect(window.location.hash).toMatch(/^#\/overview/);
    window.location.hash = '';
    for (const other of ['character', 'chat', 'memory']) expect(within(main).getByRole('button', { name: title(other) }).querySelector('[data-stub="PowerMark"]')).toBeNull();
    cleanup();
    pluginsOn('personal_agent');
    mount();
    const on = await screen.findByRole('group', { name: '主要页面' });
    expect(within(on).getByRole('button', { name: title('tasks') }).querySelector('[data-stub="PowerMark"]')).toBeNull();
  });

  it('offers no 派发任务 key and no dispatch dialog with 派发任务与定时任务 on and 日报与简报 off', async () => {
    pluginsOn('personal_agent');
    mount();
    expect(names(await screen.findByRole('group', { name: '工具' }))).toEqual(offLast(RIGHT, [...OWNED.screen_reading, ...OWNED.screen_awareness, ...OWNED.daily_brief]));
    expect(screen.queryByRole('button', { name: '派发任务' })).toBeNull();
    expect(screen.getByRole('button', { name: '定时' }).hasAttribute('data-dormant')).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('adds 提醒 and the report once 日报与简报 is on, and 待处理 and 定时 once 派发任务与定时任务 is on too', async () => {
    pluginsOn('daily_brief');
    await mountRead();
    expect(await screen.findByRole('button', { name: title('overview') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '提醒' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^待处理/ })).toBeNull();
    expect(screen.getByRole('button', { name: title('overview') })).toBeTruthy();
    expect(screen.getByRole('img', { name: /^今日运行/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '定时' }).hasAttribute('data-dormant')).toBe(true);
    cleanup();
    pluginsOn('daily_brief', 'personal_agent', 'screen_reading');
    mount();
    expect(names(await screen.findByRole('group', { name: '工具' }))).toEqual(offLast(RIGHT, OWNED.screen_awareness));
    expect(screen.getByRole('button', { name: '定时' }).hasAttribute('data-dormant')).toBe(false);
    expect(screen.getByRole('region', { name: '待处理' })).toBeTruthy();
    expect(names(screen.getByRole('group', { name: '主要页面' }))).toEqual(LEFT('character', 'chat', 'memory', 'tasks'));
  });

  it('keeps only 设置 at the top left: 待处理 is on the disc, 提醒 on the banner', async () => {
    pluginsOn('daily_brief', 'personal_agent');
    await mountRead('&state=empty');
    expect(screen.getByRole('region', { name: '待处理' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '待处理' })).toBeNull();
    expect(screen.queryByRole('button', { name: '提醒' })).toBeNull();
  });

  it('the report counts no 在做: the disc tab does', async () => {
    pluginsOn('daily_brief');
    await mountRead('&state=empty');
    expect(screen.getByRole('img', { name: /^今日运行/ }).textContent).not.toContain('进行中');
    cleanup();
    pluginsOn('daily_brief', 'coding_sessions');
    await mountRead('&state=empty');
    expect(screen.getByRole('img', { name: /^今日运行/ }).textContent).not.toContain('进行中');
  });

  it('with 派发任务与定时任务 on and 每日简报 off the disc lands on /tasks, a banner reminder on the 每日简报 switch, and the 提醒 key is left out', async () => {
    pluginsOn('personal_agent');
    await mountRead();
    const disc = await screen.findByRole('region', { name: '待处理' });
    const first = within(disc).getByRole('group', { name: /^(审批|提问|复核)：/ });
    fireEvent.click(within(first).getAllByRole('button')[0]!);
    expect(window.location.hash).toMatch(/^#\/tasks\??$/);
    window.location.hash = '';
    fireEvent.click(within(disc).getByRole('button', { name: /^另有 \d+ 项$/ }));
    expect(window.location.hash).toMatch(/^#\/tasks\??$/);
    window.location.hash = '';
    fireEvent.click(screen.getByRole('button', { name: /^提醒：.+ \S+$/ }));
    expect(window.location.hash).toBe('#/settings?group=privacy&item=plugins.daily_brief&focus=set-plugins.daily_brief');
    expect(screen.queryByRole('button', { name: '提醒' })).toBeNull();
  });

  it('shows pending approvals and running items when 派发任务与定时任务 is on and 每日简报 is off, linking to /tasks', async () => {
    pluginsOn('personal_agent');
    await mountRead();
    expect(screen.getByRole('region', { name: '待处理' })).toBeTruthy();
    const wait = screen.getByRole('button', { name: /^另有 \d+ 项$/ });
    expect(screen.queryByRole('img', { name: /^今日运行/ })).toBeNull();
    fireEvent.click(wait);
    expect(window.location.hash).toMatch(/^#\/tasks\??$/);
  });
});

describe('home after a character switch', () => {
  it('names the character a switch made outside the home page once the shell reports it done', async () => {
    const b = getBridge();
    const pushes: Array<(s: RuntimeSnapshot) => void> = [];
    vi.spyOn(b.app, 'onRuntime').mockImplementation((cb) => {
      pushes.push(cb);
      return () => {};
    });
    const client = mount();
    rereadOnCharacterSwitch(client, (cb) => b.app.onRuntime(cb));
    const push = (s: RuntimeSnapshot) => act(() => pushes.forEach((cb) => cb(s)));
    await screen.findByRole('button', { name: '角色：示例乙' });
    const before = await b.app.runtime();
    push({ ...before, character: { ...before.character, switching: true } });
    try {
      expect((await b.character.switchTo('voice_a')).ok).toBe(true);
      push(await b.app.runtime());
      expect(await screen.findByRole('button', { name: '角色：示例甲' })).toBeTruthy();
    } finally {
      await b.character.switchTo('si');
    }
  });
});

describe('home clock', () => {
  afterEach(() => vi.useRealTimers());

  it('moves its seconds every second', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    mount('', false);
    // Unstill, the fake bridge answers some reads after a second.
    await act(() => vi.advanceTimersByTimeAsync(2000));
    screen.getAllByRole('region', { name: '待处理' });
    const clock = screen.getByRole('group', { name: '时钟' });
    const shown = () => within(clock).getByText(/^\d\d:\d\d:\d\d$/).textContent;
    const start = shown();
    act(() => vi.advanceTimersByTime(1000));
    expect(shown()).not.toBe(start);
  });
});
