// 动作编排, the full-window motion editor: the mock graph drawn as nodes and wires, the clip library, the inspector following
// the selection, the unsaved count and 保存, 检查 listing the missing transitions, filling one, and its entry outside 开发者模式.
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { MotionGraph } from '../../src/pages/character/graph/MotionGraph';
import { CharacterPage } from '../../src/pages/character/Page';
import type { ConfirmSpec, Toast } from '../../src/shell/feedback';
import { setDevMode } from '../../src/shell/devMode';
import { setNavRouter } from '../../src/shell/nav';

const FIDGET = 'fidget_a';
const SIT = 'sit_a';
const SIT_DOWN = 'sit_down_a';
const STAND_UP = 'stand_up_a';

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;
let ask: Mock<(s: ConfirmSpec) => void>;

const click = (el: Element) => act(async () => void fireEvent.click(el));
const canvas = () => screen.getByRole('group', { name: '动作图' });
const nodes = () => [...canvas().querySelectorAll<HTMLElement>('[data-node]')];
const node = (label: RegExp) => nodes().find((n) => label.test(n.getAttribute('aria-label') ?? ''))!;
const wires = () => canvas().querySelectorAll('path[data-wire]:not([data-hit])');
const wire = (id: string) => canvas().querySelector<SVGPathElement>(`path[data-wire="${id}"]:not([data-hit])`)!;
const inspector = () => screen.getByRole('complementary', { name: '检视' });
const library = () => screen.getByRole('complementary', { name: '片段库' });
const libItems = () => [...library().querySelectorAll<HTMLElement>('[data-lib-item]')].map((x) => x.dataset.libItem);
const unsaved = () => document.querySelector('[data-unsaved]')?.textContent ?? '';

async function mount() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MotionGraph character="si" name="祀" switching={false} offline={false} toast={toast} ask={ask} />
    </QueryClientProvider>,
  );
  await screen.findByRole('group', { name: '动作图' });
}

async function toView(title: string) {
  await click(screen.getByRole('button', { name: /^动作图分组/ }));
  await click(screen.getByRole('option', { name: title }));
}

beforeEach(() => {
  Element.prototype.setPointerCapture = () => undefined;
  Element.prototype.releasePointerCapture = () => undefined;
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  toast = vi.fn<Toast>();
  ask = vi.fn((s: ConfirmSpec) => s.onConfirm());
});
afterEach(() => {
  cleanup();
  localStorage.removeItem('ef.devMode');
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('动作编排 · 画布', () => {
  it('draws a view of the mock graph: its triggers, the stance its chains start from, each segment and where it comes back to', async () => {
    await mount();
    await toView('思考');
    // 2 triggers, 对话站姿, think_a and its return, ponder_start's 3 segments and its return.
    expect(nodes()).toHaveLength(9);
    // 3 trigger wires, 2 entries, 2 joints inside ponder_start, 2 returns.
    expect(wires()).toHaveLength(9);
    expect(nodes().filter((n) => n.dataset.shape === 'trigger')).toHaveLength(2);
  });

  it('puts a gap where the posture breaks, wired red on both sides', async () => {
    await mount();
    await toView('坐下与座位');
    expect(nodes()).toHaveLength(7);
    expect(wires()).toHaveLength(6);
    const gap = nodes().find((n) => n.dataset.shape === 'gap')!;
    expect(gap.getAttribute('aria-label')).toContain('缺过渡');
    expect(canvas().querySelectorAll('path[data-wire][data-state="missing"]')).toHaveLength(2);
  });

  it('colours a joined wire by the pose it carries, and draws a jump with no transition between as hard', async () => {
    await mount();
    // fidget_a comes back to 对话站姿 46 cm away.
    expect(wire('seg/fidget_a/fidget_a/0:o>back/fidget_a:i').dataset.state).toBe('hard');
    expect(wire('base/idle_a:o>seg/fidget_a/fidget_a/0:i').dataset.state).toBe('lit');
    expect(wire('base/idle_a:o>seg/fidget_a/fidget_a/0:i').dataset.tone).toBe('blue');
    await toView('坐下与座位');
    // sit_down_a ends seated.
    expect(wire('seg/sit_down_a/sit_down_a/0:o>seg/sit_down_a/sit_a/0:i').dataset.tone).toBe('green');
  });
});

describe('动作编排 · 选中连线', () => {
  it('selects a joint by its wire: the inspector shows its two ends, their poses, the gap and that it cuts hard; Esc lets go', async () => {
    await mount();
    const hit = canvas().querySelector<SVGElement>('[data-hit][data-wire="seg/fidget_a/fidget_a/0:o>back/fidget_a:i"]')!;
    await act(async () => {
      fireEvent.pointerDown(hit, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
      fireEvent.pointerUp(hit, { pointerId: 1, clientX: 10, clientY: 10 });
    });
    expect(wire('seg/fidget_a/fidget_a/0:o>back/fidget_a:i').hasAttribute('data-picked')).toBe(true);
    const pane = inspector().querySelector<HTMLElement>('[data-inspector="wire"]')!;
    expect(within(pane).getByRole('heading', { level: 2 }).textContent).toBe(`${FIDGET} → 对话站姿`);
    expect(pane.textContent).toContain('站 › 站');
    expect(pane.textContent).toContain('46 cm');
    expect(pane.textContent).toContain('跳切');
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    expect(wire('seg/fidget_a/fidget_a/0:o>back/fidget_a:i').hasAttribute('data-picked')).toBe(false);
    expect(inspector().querySelector('[data-inspector="wire"]')).toBeNull();
    expect(canvas()).toBeTruthy();
  });
});

describe('动作编排 · 拖进画布', () => {
  /** Drops library item `id` on the canvas over node `el`, as the browser does: at a client point, the item in the data. */
  const dropOn = async (id: string, el: HTMLElement) => {
    const [x, y] = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(el.style.transform)!.slice(1).map(Number) as [number, number];
    const data = { types: ['application/x-motion-clip'], getData: (t: string) => (t === 'application/x-motion-clip' ? id : '') } as unknown as DataTransfer;
    // The canvas sits at the client origin in jsdom; the world is moved by the view.
    const world = canvas().querySelector<HTMLElement>('[data-world]')!.style.transform;
    const [vx, vy, z] = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/.exec(world)!.slice(1).map(Number) as [number, number, number];
    const at = { clientX: vx + (x + 10) * z, clientY: vy + (y + 10) * z };
    for (const type of ['dragover', 'drop']) {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, ...at });
      Object.defineProperty(e, 'dataTransfer', { value: data });
      await act(async () => void canvas().dispatchEvent(e));
    }
  };

  it('puts a generated clip and an imported one into the chain where they land', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    await mount();
    await toView('思考');
    // On where ponder_start comes back: after its last segment.
    await dropOn('pat_a', nodes().find((n) => n.dataset.node === 'back/ponder_start')!);
    expect(unsaved()).toContain('未保存 1 处');
    expect(node(/^pat_a，/)).toBeTruthy();
    // On a segment: before it.
    await dropOn('spin_gen_a', node(/^ponder_end，/));
    expect(unsaved()).toContain('未保存 2 处');
    expect(node(/^spin_gen_a，/)).toBeTruthy();
    await click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(apply).toHaveBeenCalledWith(
        expect.objectContaining({
          edits: [
            { op: 'insert', chain: 'ponder_start', index: 3, clip: 'pat_a' },
            { op: 'insert', chain: 'ponder_start', index: 2, clip: 'spin_gen_a' },
          ],
        }),
      ),
    );
    expect(toast).not.toHaveBeenCalledWith('请先在图中选中缺过渡、片段或触发节点，再点击片段', expect.anything());
  });

  it('refuses a clip the chain already plays, and adds no edit', async () => {
    await mount();
    await toView('思考');
    // The library lists a chain once, by its first clip.
    await dropOn('ponder_start', node(/^ponder_end，/));
    expect(unsaved()).toBe('');
    expect(toast).toHaveBeenLastCalledWith('「ponder_start」已存在于当前动作链中', { severity: 'warning' });
  });

  it('refuses a chain that starts in another posture than the trigger plays in', async () => {
    const use = MOTION_GRAPH.clips.find((c) => c.name === 'pat_a')!.uses[0] as Record<string, unknown>;
    use.posture = 'sit';
    try {
      await mount();
      await toView('点击与进场');
      await dropOn(FIDGET, nodes().find((n) => n.getAttribute('aria-label') === '触发：点击头顶')!);
      expect(unsaved()).toBe('');
      expect(toast).toHaveBeenLastCalledWith('「fidget_a」的起始姿态与「点击头顶」不匹配', { severity: 'warning' });
    } finally {
      delete use.posture;
    }
  });
});

describe('动作编排 · 读取', () => {
  it('keeps the draft when reading the graph again fails, and says so in place', async () => {
    const real = bridge.agentd.request.bind(bridge.agentd);
    const request = vi.spyOn(bridge.agentd, 'request');
    await mount();
    await click(nodes().find((n) => n.dataset.shape === 'trigger')!);
    await click(within(inspector()).getByRole('button', { name: `「${FIDGET}」的权重：增加` }));
    expect(unsaved()).toContain('未保存 1 处');
    request.mockImplementation(async (method, path, body) => {
      if (String(path).endsWith('/motion-graph')) throw { code: 'offline', detail: 'down' };
      return real(method, path, body);
    });
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(inspector().textContent).toContain('读取动作图失败'));
    expect(unsaved()).toContain('未保存 1 处');
    expect(canvas()).toBeTruthy();
    focusManager.setFocused(undefined);
  });

  it('says there is no character to edit when none is in use, rather than loading for ever', async () => {
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MotionGraph character="" name="" switching={false} offline={false} toast={toast} ask={ask} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('无可编辑的角色：当前桌面没有正在使用的角色')).toBeTruthy();
    expect(screen.queryByText('正在读取…')).toBeNull();
  });
});

describe('动作编排 · 基础姿态', () => {
  it('shows a stance from another view in the view that draws it', async () => {
    const e = MOTION_GRAPH.edges.find((x) => x.id === 'edge:idle_a>wave_a')!;
    e.from = 'relax_a';
    try {
      await mount();
      await click(library().querySelector('[data-lib-item="relax_a"]')!);
      expect(toast).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /^动作图分组/ }).textContent).toContain('点击与进场');
      expect(nodes().find((n) => n.getAttribute('aria-label') === '放松站姿')!.getAttribute('aria-pressed')).toBe('true');
    } finally {
      e.from = 'idle_a';
    }
  });
});

describe('动作编排 · 时间轴', () => {
  const timeline = () => screen.getByRole('region', { name: '时间轴' });
  const steps = () => [...timeline().querySelectorAll<HTMLElement>('[data-lane="clips"] > div')].filter((b) => !b.dataset.base).map((b) => b.textContent);

  it('lists the selected chain’s clips in play order with how long each plays, and the whole', async () => {
    await mount();
    await toView('思考');
    expect(timeline().textContent).toContain('请先在图中选择一条动作链');
    await click(node(/^ponder_loop，/));
    expect(steps()).toEqual(['起1.5 秒', '循环 · 保持 2 秒2–2 秒里取中间', '收1.1 秒']);
    expect(timeline().textContent).toContain('对话站姿›ponder_start›对话站姿');
    // The chain's 4.6 s after the 0.4 s blend in from the stance.
    expect(timeline().textContent).toContain('/ 5 秒');
  });

  it('says a clip without a length is unknown rather than giving it a number', async () => {
    const seg = MOTION_GRAPH.chains.ponder_start[2]! as { length_s?: number | null };
    const was = seg.length_s;
    seg.length_s = null;
    try {
      await mount();
      await toView('思考');
      await click(node(/^ponder_end，/));
      expect(steps()[2]).toBe('收未知');
      expect(timeline().textContent).toContain('/ 未知');
    } finally {
      seg.length_s = was;
    }
  });
});

describe('动作编排 · 触发的名字', () => {
  it('names an event trigger in words, not by its key', async () => {
    await mount();
    await toView('点击与进场');
    expect(nodes().some((n) => n.getAttribute('aria-label') === '触发：点击头顶')).toBe(true);
    expect(canvas().textContent).not.toContain('click.head');
    expect(library().textContent).not.toContain('click.head');
  });
});

describe('动作编排 · 片段库', () => {
  it('filters by kind and by name, and has no MMD dance', async () => {
    await mount();
    // A clip group lists three until a search narrows it.
    await act(async () => void fireEvent.change(within(library()).getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: 'stand' } }));
    expect(libItems()).toContain(STAND_UP);
    expect(libItems()).not.toContain('imported_vmd_dance_a');
    expect(library().textContent).not.toContain('舞蹈甲');
    await act(async () => void fireEvent.change(within(library()).getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: '' } }));
    await click(within(library()).getByRole('radio', { name: '触发' }));
    expect(libItems().length).toBeGreaterThan(0);
    expect(libItems().every((x) => x!.startsWith('pool:'))).toBe(true);
    await click(within(library()).getByRole('radio', { name: '全部' }));
    await act(async () => void fireEvent.change(within(library()).getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: 'ponder' } }));
    // A chain is listed once, by its first clip, with its segment count.
    expect(libItems()).toEqual(['ponder_start']);
    expect(library().textContent).toContain('ponder_start · 3 段');
  });
});

describe('动作编排 · 检视', () => {
  it('follows the selected node: a segment, then a trigger', async () => {
    await mount();
    await toView('思考');
    await click(node(/ponder_loop/));
    expect(within(inspector()).getByRole('heading', { level: 2 }).textContent).toBe('ponder_loop');
    expect(inspector().textContent).toContain('循环');
    await click(nodes().find((n) => n.dataset.shape === 'trigger')!);
    expect(within(inspector()).getByRole('heading', { level: 2 }).textContent).toBe('思考中');
  });

  it('counts a change as unsaved, undoes it, and saves the pool through motionOverrides.set', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount();
    await click(nodes().find((n) => n.dataset.shape === 'trigger')!);
    expect(unsaved()).toBe('');
    await click(within(inspector()).getByRole('button', { name: `「${FIDGET}」的权重：增加` }));
    expect(unsaved()).toContain('未保存 1 处');
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(unsaved()).toBe('');
    await click(screen.getByRole('button', { name: '重做' }));
    await click(screen.getByRole('button', { name: '保存' }));
    expect(set).toHaveBeenCalledWith('si', { chains: {}, pools: { 'idle.t1': [{ clip: FIDGET, weight: 2 }] }, blend_in: {} });
    await waitFor(() => expect(unsaved()).toBe(''));
  });

  it('draws 撤销 and 重做 as icon keys named by their words', async () => {
    await mount();
    for (const [name, icon] of [['撤销', 'undo'], ['重做', 'redo']] as const) {
      const key = screen.getByRole('button', { name });
      expect(key.dataset.stub).toBe('IconBtn');
      expect(key.dataset.icon).toBe(icon);
      expect(key.title).toBe(name);
      expect(key.textContent).toBe('');
    }
  });
});

describe('动作编排 · 检查', () => {
  it('lists the missing transition and takes the canvas to it', async () => {
    await mount();
    await click(screen.getByRole('button', { name: /^检查/ }));
    const list = within(inspector()).getAllByRole('button').filter((b) => b.hasAttribute('data-problem'));
    const gap = list.find((b) => b.dataset.problem === 'gap')!;
    expect(gap.textContent).toContain(`${SIT} → heart_a`);
    await click(gap);
    expect(nodes().find((n) => n.dataset.shape === 'gap')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('gives each problem its whole text as a tip, and a hard cut its gap to 0.1 cm', async () => {
    const e = MOTION_GRAPH.edges.find((x) => x.id === 'edge:fidget_a>idle_a')!;
    e.gap = 40.1;
    try {
      await mount();
      await click(screen.getByRole('button', { name: /^检查/ }));
      const hard = within(inspector()).getAllByRole('button').find((b) => b.dataset.problem === 'hard')!;
      expect(hard.textContent).toContain('姿态偏差 40.1 cm');
      expect(hard.title).toBe(`${FIDGET} → idle_a\n姿态偏差 40.1 cm，衔接时将跳切`);
    } finally {
      e.gap = 46;
    }
  });

  it('fills the gap with a stand-up clip from the library, and saves it as an insert after the rebuild is agreed to', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    await mount();
    await toView('坐下与座位');
    await click(nodes().find((n) => n.dataset.shape === 'gap')!);
    await act(async () => void fireEvent.change(within(library()).getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: 'stand_up' } }));
    await click(library().querySelector(`[data-lib-item="${STAND_UP}"]`)!);
    expect(nodes().some((n) => n.dataset.shape === 'gap')).toBe(false);
    expect(unsaved()).toContain('未保存 1 处');
    await click(screen.getByRole('button', { name: '保存' }));
    const edits = [{ op: 'insert', chain: SIT_DOWN, index: 2, clip: STAND_UP }];
    await waitFor(() => expect(apply).toHaveBeenCalledWith(expect.objectContaining({ character: 'si', edits })));
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ edits }));
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe('动作编排 · 入口', () => {
  it('is a key at the end of the 动作 tab bar outside 开发者模式 and opens the editor over the whole page', async () => {
    setDevMode(false);
    const root = createRootRoute({ component: CharacterPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&pane=motion'] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('tablist', { name: '角色页签' });
    await click(screen.getByRole('button', { name: '动作编排' }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).get('pane')).toBe('chain'));
    expect(await screen.findByRole('group', { name: '动作图' })).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: '角色页签' })).toBeNull();
    await click(screen.getByRole('button', { name: '返回角色页' }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).get('pane')).toBe('motion'));
  });

  it('goes back to 动作库 on Esc, as the window has no other top bar while it is open', async () => {
    setDevMode(false);
    const root = createRootRoute({ component: CharacterPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&pane=chain'] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('group', { name: '动作图' });
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).get('pane')).toBe('motion'));
  });
});
