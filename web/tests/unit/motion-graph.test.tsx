import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { CharacterPage } from '../../src/pages/character/Page';
import { isDisabled } from './dom';
import type { ConfirmSpec, Toast } from '../../src/shell/feedback';
import { setNavRouter } from '../../src/shell/nav';
import { FIDGET, IDLE, PAT, PONDER, PONDER_END, PONDER_LOOP, THINK, WAVE, canvas, click, inspector, mount as mountGraph, node, nodes, openFold, pick, pose, still, toView, trigger } from './graphPage';

const KEY = 'si@1.2.42#0';
const POSES = {
  [IDLE]: still(0),
  [THINK]: still(1),
  [PONDER]: { start: pose(0), end: pose(5) },
  [PONDER_LOOP]: { start: pose(6), end: pose(9) },
  [PONDER_END]: { start: pose(7), end: pose(0) },
  [FIDGET]: still(5),
  [WAVE]: still(20),
};
const PACK = structuredClone({ chains: MOTION_GRAPH.chains, edges: MOTION_GRAPH.edges });

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;
let ask: Mock<(s: ConfirmSpec) => void>;

const mount = () => mountGraph(toast, { ask });
const cand = (clip: string) => inspector().querySelector<HTMLElement>(`[data-cand="${clip}"]`)!;
const ponderNodes = () => nodes().filter((n) => n.dataset.node!.startsWith('seg/ponder_start/')).map((n) => n.getAttribute('aria-label')!.split('，')[0]);
const step = (name: '撤销' | '重做') => click(screen.getByRole('button', { name }));
/** The window comes back to the front, which reads the graph again. */
const refocus = () =>
  act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
beforeEach(() => {
  Object.assign(MOTION_GRAPH, structuredClone(PACK), { poses: POSES, package_key: KEY, chain_edits: [] });
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  toast = vi.fn<Toast>();
  ask = vi.fn((s: ConfirmSpec) => s.onConfirm());
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  const g = MOTION_GRAPH as Record<string, unknown>;
  delete g.poses;
  g.package_key = 'si@1.0.0#0';
  delete window.agenticComplex;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('动作编排 › 改结构', () => {
  const insertFidget = async (open: () => Promise<unknown> = mount) => {
    await open();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
  };

  const replaceEnd = async (clip: string) => {
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(clip)).getByRole('button', { name: '替换' }));
    await waitFor(() => expect(nodes().some((n) => n.getAttribute('aria-label')!.startsWith('挥手'))).toBe(true));
  };

  it('saves an inserted segment at once, and undoes and redoes it in her pack', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    await insertFidget();
    const insert = { op: 'insert', chain: PONDER, index: 1, clip: FIDGET };
    expect(apply).toHaveBeenCalledExactlyOnceWith({ schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: KEY, edits: [insert] });
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, PONDER_END]));
    expect(apply.mock.lastCall![0]).toMatchObject({ edits: [{ op: 'restore' }], step: true });
    await step('重做');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
  });

  it('asks again what the last change to the packages is once an edit is saved, which is that change now', async () => {
    const last = vi.spyOn(bridge.character, 'lastChange');
    const router = createRouter({ routeTree: createRootRoute({ component: CharacterPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&pane=chain'] }) });
    setNavRouter(router);
    let asked = 0;
    await insertFidget(async () => {
      render(
        <QueryClientProvider client={createQueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      await screen.findByRole('group', { name: '动作图' });
      asked = last.mock.calls.length;
    });
    await waitFor(() => expect(last.mock.calls.length).toBeGreaterThan(asked));
  });

  it('keeps an earlier edit when a later one is undone', async () => {
    await insertFidget();
    await replaceEnd(WAVE);
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
  });

  it('keeps every edit when an undo is refused', async () => {
    await insertFidget();
    await replaceEnd(WAVE);
    const { apply } = bridge.avatar.motionChain;
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockImplementation(async (p) => {
      if (p.edits.length > 1 || p.edits[0].op !== 'restore') throw { code: 'chain_refused', detail: JSON.stringify([{ edit: null, reason: `no_return:${FIDGET}` }]) };
      return apply(p);
    });
    await step('撤销');
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('没有改成'), { severity: 'danger' }));
    expect(MOTION_GRAPH.chains[PONDER]!.map((s) => s.clip)).toEqual([PONDER, FIDGET, PONDER_LOOP, WAVE]);
  });

  it('undoes only the change made here when her pack had edits already', async () => {
    await bridge.avatar.motionChain.apply({ schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: KEY, edits: [{ op: 'insert', chain: PONDER, index: 1, clip: FIDGET }] });
    await mount();
    await toView('思考');
    await replaceEnd(WAVE);
    await step('撤销');
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]));
  });

  it('puts another clip in the place of one just put in, whose own chain is as it was again', async () => {
    await insertFidget();
    await replaceEnd(WAVE);
    await pick(node('挥手'));
    await openFold('替换或前插');
    await click(within(cand(PAT)).getByRole('button', { name: '替换' }));
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PAT]));
    expect(MOTION_GRAPH.chain_edits.some((e: { clip: string }) => e.clip === WAVE)).toBe(false);
  });

  it('does not play an edited chain on the desktop as it was before, after the page is opened again', async () => {
    const play = vi.spyOn(bridge.avatar, 'playChain');
    await insertFidget();
    cleanup();
    await mount();
    await toView('思考');
    await pick(node(FIDGET));
    await click(screen.getByRole('button', { name: '桌面试播' }));
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('要等角色下次启动'), { severity: 'warning' });
    expect(play).not.toHaveBeenCalled();
  });

  it('leaves the chain as it was when the pack refuses an edit, and says why', async () => {
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockRejectedValueOnce({ code: 'chain_refused', detail: JSON.stringify([{ edit: 0, reason: `stance_breaks:${FIDGET}>${PONDER_LOOP}` }]) });
    await insertFidget();
    expect(toast).toHaveBeenLastCalledWith('没有改成：fidget_a 与 ponder_loop 的姿态无法连续衔接', { severity: 'danger' });
    expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, PONDER_END]);
    expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true);
  });

  it('does not undo over chains it did not make, once something else rewrote the pack', async () => {
    await insertFidget();
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(false));
    Object.assign(MOTION_GRAPH, { package_key: 'si@1.2.43#1733550000000000000' });
    await refocus();
    await waitFor(() => expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true));
  });

  it('saves a hold still being dragged when the page is left', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    Object.assign(MOTION_GRAPH.clips.find((c) => c.name === PONDER_LOOP)!, { origin: 'imported' });
    try {
      const { unmount } = await mount();
      await toView('思考');
      await pick(node(PONDER_LOOP));
      fireEvent.change(within(inspector()).getByRole('slider', { name: /保持秒数$/ }), { target: { value: '4' } });
      unmount();
      await waitFor(() => expect(apply.mock.lastCall![0].edits).toEqual([{ op: 'set', clip: PONDER_LOOP, hold: 4 }]));
    } finally {
      Object.assign(MOTION_GRAPH.clips.find((c) => c.name === PONDER_LOOP)!, { origin: 'game' });
    }
  });

  it('restores the pack only once agreed, and offers it for changed chains only', async () => {
    ask.mockImplementation(() => {});
    await insertFidget();
    await click(await screen.findByRole('button', { name: '恢复原样' }));
    expect(ponderNodes()).toContain(FIDGET);
    await act(async () => ask.mock.lastCall![0].onConfirm());
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, PONDER_END]));
    expect(screen.queryByRole('button', { name: '恢复原样' })).toBeNull();
  });

  it('puts a clip dropped from the library into the chain where it lands', async () => {
    const dropOn = async (id: string, el: HTMLElement) => {
      const [x, y] = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(el.style.transform)!.slice(1).map(Number) as [number, number];
      const data = { types: ['application/x-motion-clip'], getData: () => id };
      // The canvas sits at the client origin in jsdom; the world is moved by the view.
      const world = canvas().querySelector<HTMLElement>('[data-world]')!.style.transform;
      const [vx, vy, z] = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([-\d.]+)\)/.exec(world)!.slice(1).map(Number) as [number, number, number];
      for (const type of ['dragover', 'drop']) {
        const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: vx + (x + 10) * z, clientY: vy + (y + 10) * z });
        Object.defineProperty(e, 'dataTransfer', { value: data });
        await act(async () => void canvas().dispatchEvent(e));
      }
    };
    await mount();
    await toView('思考');
    await dropOn(PAT, nodes().find((n) => n.dataset.node === `back/${PONDER}`)!);
    await waitFor(() => expect(ponderNodes()).toContain(PAT));
    await dropOn('spin_gen_a', node(PONDER_END));
    await waitFor(() => expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, 'spin_gen_a', PONDER_END, PAT]));
  });
});

describe('动作编排 › 触发和播放参数', () => {
  const stored = () => bridge.avatar.motionOverrides.get('si');
  const often = (pool: string, clip: string) => within(inspector()).getByRole('slider', { name: `「${pool}」中「${clip}」出现多少` });

  it('saves how often a motion comes as it is set, with the others at their share, and undoes and redoes it', async () => {
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    // The pack's weights 1 and 2.
    fireEvent.change(often('思考中', THINK), { target: { value: '9' } });
    await waitFor(async () => expect((await stored()).pools).toEqual({ 'session.thinking': [{ clip: THINK, weight: 1000 }, { clip: PONDER, weight: 200 }] }));
    await step('撤销');
    await waitFor(async () => expect((await stored()).pools).toEqual({}));
    await step('重做');
    await waitFor(async () => expect((await stored()).pools['session.thinking']![0]).toEqual({ clip: THINK, weight: 1000 }));
  });

  it('puts a value back when it cannot be stored, and saves the newest of a drag', async () => {
    let refuse!: (e: unknown) => void;
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set').mockReturnValueOnce(new Promise((_, no) => (refuse = no)));
    await mount();
    await toView('思考');
    await pick(trigger('思考中'));
    const before = (often('思考中', THINK) as HTMLInputElement).value;
    fireEvent.change(often('思考中', THINK), { target: { value: '7' } });
    expect((often('思考中', THINK) as HTMLInputElement).value).toBe('7');
    await act(async () => refuse({ code: 'not_stored', detail: 'EACCES' }));
    expect(toast).toHaveBeenLastCalledWith('动作设置保存失败：无法写入配置文件', expect.objectContaining({ severity: 'danger' }));
    expect((often('思考中', THINK) as HTMLInputElement).value).toBe(before);
    expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true);
    for (const value of ['6', '7', '8', '9']) fireEvent.change(often('思考中', THINK), { target: { value } });
    await waitFor(() => expect(set.mock.lastCall![1].pools['session.thinking']![0]!.weight).toBe(1000));
    await step('撤销');
    await waitFor(async () => expect((await stored()).pools).toEqual({}));
  });

  it.each([{ offline: true }, { switching: true }])('locks every write with %o, and can still be browsed', async (o) => {
    await mountGraph(toast, o);
    await toView('思考');
    await pick(trigger('思考中'));
    expect((often('思考中', THINK) as HTMLInputElement).disabled).toBe(true);
  });

  it('keeps the last motion of a pool', async () => {
    await mount();
    await pick(trigger('空闲 · 第 1 档'));
    await click(within(inspector()).getByRole('button', { name: `移除「${FIDGET}」` }));
    expect(inspector().querySelector(`[data-entry="${FIDGET}"]`)).not.toBeNull();
    expect((await stored()).pools).toEqual({});
  });

  it('stays open when reading the graph again fails, and says so above it', async () => {
    await mount();
    await pick(trigger('空闲 · 第 1 档'));
    vi.spyOn(bridge.agentd, 'request').mockRejectedValue({ code: 'internal', detail: 'down' });
    await refocus();
    await waitFor(() => expect(screen.getByText(/^读取动作编排失败/)).toBeTruthy());
    expect(inspector().querySelector(`[data-entry="${FIDGET}"]`)).not.toBeNull();
  });

  it('saves a cleared blend over the stored set, whose other values stay', async () => {
    await bridge.avatar.motionOverrides.set('si', { pools: {}, blend_in: { [PONDER_END]: 0.8, [IDLE]: 0.6 } });
    await mount();
    await toView('思考');
    const pane = await pick(node(PONDER_END));
    await click(within(pane).getByRole('button', { name: '恢复默认' }));
    await waitFor(async () => expect(await stored()).toEqual({ pools: {}, blend_in: { [IDLE]: 0.6 } }));
  });

  it('takes her proposal for a pool the pack leaves empty', async () => {
    await mount();
    await toView('点击与进场');
    await waitFor(() => expect(trigger('点击脸颊')).toBeTruthy());
    const ins = await pick(trigger('点击脸颊'));
    await click(within(ins.querySelector<HTMLElement>(`[data-proposal="${PAT}"]`)!).getByRole('button', { name: '采纳' }));
    await waitFor(async () => expect((await stored()).pools).toEqual({ 'click.cheek': [{ clip: PAT, weight: 100 }] }));
  });
});

describe('动作编排 › 动作开关', () => {
  it('switches a chain that belongs to no action by itself, and shows it off when opened again', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
    const own = async () => {
      const view = await mount();
      await toView('思考');
      return { view, at: await within(await pick(node(PONDER_END))).findByRole('switch') };
    };
    const { view, at } = await own();
    expect(at.getAttribute('aria-checked')).toBe('true');
    await click(at);
    expect(set).toHaveBeenCalledExactlyOnceWith('si', { [PONDER]: false });
    view.unmount();
    expect((await own()).at.getAttribute('aria-checked')).toBe('false');
  });

  it('flips her action at once: 动作开关 shows the same, and a flip there is the one shown here', async () => {
    const set = vi.spyOn(bridge.avatar, 'setActionSwitches');
    const root = createRootRoute({ component: CharacterPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&pane=chain'] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const inGraph = async () => {
      await screen.findByRole('group', { name: '动作图' });
      await toView('点击与进场');
      return within(await pick(node('挥手'))).findByRole('switch', { name: '挥手' });
    };
    await click(await inGraph());
    expect(set).toHaveBeenCalledExactlyOnceWith('si', { wave: false });
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    await act(async () => void router.navigate({ search: { still: '1', pane: 'motion' } as never }));
    await click(await screen.findByRole('tab', { name: /开关/ }));
    const row = () => within(document.querySelector<HTMLElement>('[data-motion-switch="wave"]')!).getByRole('switch');
    await waitFor(() => expect(row().getAttribute('aria-checked')).toBe('false'));
    await click(row());
    await act(async () => void router.navigate({ search: { still: '1', pane: 'chain' } as never }));
    expect((await inGraph()).getAttribute('aria-checked')).toBe('true');
  });
});

describe('动作 › 开关', () => {
  it('reads her motions again when a setting that is one of their rows changed elsewhere', async () => {
    const told: Array<(c: { ids: string[] }) => void> = [];
    vi.spyOn(bridge.settings, 'onChange').mockImplementation((cb) => (told.push(cb as never), () => {}));
    let on = true;
    vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => [{ id: 'look_cursor', label: '看向鼠标', enabled: on, section: 'touch' }]);
    const router = createRouter({ routeTree: createRootRoute({ component: CharacterPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&pane=motion'] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await click(await screen.findByRole('tab', { name: /开关/ }));
    const row = () => screen.getByRole('switch', { name: '看向鼠标' }).getAttribute('aria-checked');
    await waitFor(() => expect(row()).toBe('true'));
    on = false;
    await act(async () => told.forEach((cb) => cb({ ids: ['beh.mouse'] })));
    await waitFor(() => expect(row()).toBe('false'));
  });
});

describe('动作编排 › 入口', () => {
  it('keeps a moved block where it was put after the page is left, until 整理', async () => {
    const { unmount } = await mount();
    const home = nodes()[0]!.style.cssText;
    await click(nodes()[0]!);
    fireEvent.keyDown(nodes()[0]!, { key: 'ArrowRight' });
    const moved = nodes()[0]!.style.cssText;
    expect(moved).not.toBe(home);
    unmount();
    await mount();
    expect(nodes()[0]!.style.cssText).toBe(moved);
    await click(screen.getByRole('button', { name: '整理' }));
    expect(nodes()[0]!.style.cssText).toBe(home);
  });

  it('gives the shell the timeline stage cell as the one preview layer, and goes back to 动作库 on Esc', async () => {
    const root = createRootRoute({ component: CharacterPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&pane=chain'] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('group', { name: '动作图' });
    const layers = document.querySelectorAll('[data-preview-layer]');
    expect(layers).toHaveLength(1);
    expect(layers[0]!.closest('[data-timeline]')).not.toBeNull();
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).get('pane')).toBe('motion'));
  });
});
