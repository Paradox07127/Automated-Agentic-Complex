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
import { FIDGET, IDLE, PAT, PONDER, PONDER_END, PONDER_LOOP, THINK, WAVE, canvas, click, inspector, mount as mountGraph, node, nodes, openFold, pick, pose, save, still, toView, trigger, unsaved } from './graphPage';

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
const NO_CHANGES = { chains_added: [], chains_removed: [], chains_changed: [] };

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;
let ask: Mock<(s: ConfirmSpec) => void>;

const mount = () => mountGraph(toast, { ask });
const cand = (clip: string) => inspector().querySelector<HTMLElement>(`[data-cand="${clip}"]`)!;
const ponderNodes = () => nodes().filter((n) => n.dataset.node!.startsWith('seg/ponder_start/')).map((n) => n.getAttribute('aria-label')!.split('，')[0]);
const heavier = () => click(within(inspector()).getByRole('button', { name: `「${FIDGET}」的权重：增加` }));
/** Opens 思考 and swaps the last segment for FIDGET. */
async function replaceEnd() {
  const view = await mount();
  await toView('思考');
  await pick(node(PONDER_END));
  await openFold('替换或前插');
  await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
  return view;
}
/** The window comes back to the front, which reads the graph again. */
const refocus = () =>
  act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
/** Answers the graph read with `body` laid over the demo's. */
function graphReads(body: () => object) {
  const real = bridge.agentd.request.bind(bridge.agentd);
  return vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, b) => {
    const r = await real(method, path, b);
    return String(path).endsWith('/motion-graph') ? ({ ...r, body: { ...(r.body as object), ...body() } } as typeof r) : r;
  });
}

beforeEach(() => {
  Object.assign(MOTION_GRAPH, { poses: POSES, package_key: KEY });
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
  it('rebuilds with an inserted segment only once the check passed and the user agreed', async () => {
    ask.mockImplementation(() => {});
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]);
    await save();
    expect(ask.mock.lastCall![0].note).toContain('会暂时离开桌面并重新加载');
    expect(apply).not.toHaveBeenCalled();
    await act(async () => ask.mock.lastCall![0].onConfirm());
    expect(apply).toHaveBeenCalledExactlyOnceWith({ schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: KEY, edits: [{ op: 'insert', chain: PONDER, index: 1, clip: FIDGET }] });
    await waitFor(() => expect(unsaved()).toBe(''));
  });

  it('does not rebuild over a failed check, says why, and can still undo the edit', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    vi.spyOn(bridge.avatar.motionChain, 'check').mockResolvedValueOnce({ ok: false, problems: [{ edit: 0, reason: `stance_breaks:${FIDGET}>${PONDER_LOOP}` }], graph_changes: NO_CHANGES });
    await replaceEnd();
    await pick(trigger('思考中'));
    await click(within(inspector()).getAllByRole('button', { name: /的权重：增加$/ })[0]!);
    expect(unsaved()).toContain('未保存 2 处');
    await save();
    expect(ask).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(inspector().querySelector('[data-problem="refused"]')!.textContent).toContain('fidget_a 与 ponder_loop 的姿态无法连续衔接');
    expect(unsaved()).toContain('未保存 1 处');
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(unsaved()).toBe('');
    expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, PONDER_END]);
  });

  it('holds undo, redo and leaving while the check runs, and asks nothing once the editor is gone', async () => {
    let pass!: (c: Awaited<ReturnType<typeof bridge.avatar.motionChain.check>>) => void;
    vi.spyOn(bridge.avatar.motionChain, 'check').mockReturnValueOnce(new Promise((r) => (pass = r)));
    const { unmount } = await replaceEnd();
    await save();
    for (const name of ['撤销', '重做']) expect(isDisabled(screen.getByRole('button', { name }))).toBe(true);
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    expect(ask).not.toHaveBeenCalled();
    unmount();
    await act(async () => pass({ ok: true, problems: [], graph_changes: { ...NO_CHANGES, chains_changed: [PONDER] } }));
    expect(ask).not.toHaveBeenCalled();
  });

  it('keeps the edits when the rebuild is refused', async () => {
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockRejectedValueOnce({ code: 'chain_refused', detail: JSON.stringify([{ edit: 0, reason: `cycle:${PONDER}` }]) });
    await replaceEnd();
    await save();
    await waitFor(() => expect(inspector().querySelector('[data-problem="refused"]')!.textContent).toContain('以 ponder_start 起始的动作链会形成自身闭环'));
    expect(unsaved()).toContain('未保存 1 处');
  });

  it('does not apply a pending edit to a replacement pack', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    await replaceEnd();
    const request = graphReads(() => ({ package_key: 'si@1.2.42#1733550000000000000' }));
    await refocus();
    await waitFor(() => expect(request.mock.calls.some((c) => String(c[1]).endsWith('/motion-graph'))).toBe(true));
    await save();
    expect(toast).toHaveBeenLastCalledWith('角色包在编辑后已变更，请放弃当前修改后重新编辑', { severity: 'warning' });
    expect(check).not.toHaveBeenCalled();
  });

  it('restores the pack only once agreed, and offers it for changed chains only', async () => {
    ask.mockImplementation(() => {});
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    let edited = true;
    graphReads(() => ({ chains_edited: edited }));
    await mount();
    await click(screen.getByRole('button', { name: '恢复原样' }));
    expect(apply).not.toHaveBeenCalled();
    edited = false;
    await act(async () => ask.mock.lastCall![0].onConfirm());
    expect(apply).toHaveBeenCalledExactlyOnceWith({ schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: KEY, edits: [{ op: 'restore' }] });
    await waitFor(() => expect(screen.queryByRole('button', { name: '恢复原样' })).toBeNull());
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
    await dropOn('spin_gen_a', node(PONDER_END));
    expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, 'spin_gen_a', PONDER_END, PAT]);
  });
});

describe('动作编排 › 触发和播放参数', () => {
  it('undoes, redoes and saves a weight, and keeps it when the save is refused', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set').mockRejectedValueOnce({ code: 'not_stored', detail: 'EACCES' });
    await mount();
    await pick(trigger('空闲 · 第 1 档'));
    await heavier();
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(unsaved()).toBe('');
    await click(screen.getByRole('button', { name: '重做' }));
    await save();
    expect(toast).toHaveBeenLastCalledWith('动作设置保存失败：无法写入配置文件', expect.objectContaining({ severity: 'danger' }));
    expect(unsaved()).toContain('未保存 1 处');
    await save();
    expect(set).toHaveBeenLastCalledWith('si', { pools: { 'idle.t1': [{ clip: FIDGET, weight: 2 }] }, blend_in: {} });
    await waitFor(() => expect(unsaved()).toBe(''));
  });

  it.each([{ offline: true }, { switching: true }])('locks every write with %o, and can still be browsed', async (o) => {
    await mountGraph(toast, o);
    await pick(trigger('空闲 · 第 1 档'));
    expect(isDisabled(within(inspector()).getByRole('button', { name: `「${FIDGET}」的权重：增加` }))).toBe(true);
  });

  it('keeps the last motion of a pool', async () => {
    await mount();
    await pick(trigger('空闲 · 第 1 档'));
    await click(within(inspector()).getByRole('button', { name: `移除「${FIDGET}」` }));
    expect(inspector().querySelector(`[data-entry="${FIDGET}"]`)).not.toBeNull();
    expect(unsaved()).toBe('');
  });

  it('keeps the draft when reading the graph again fails, and says so in place', async () => {
    await mount();
    await pick(trigger('空闲 · 第 1 档'));
    await heavier();
    vi.spyOn(bridge.agentd, 'request').mockRejectedValue({ code: 'offline', detail: 'down' });
    await refocus();
    await waitFor(() => expect(inspector().textContent).toContain('读取动作图失败'));
    expect(unsaved()).toContain('未保存 1 处');
  });

  it('saves a cleared blend over the stored set, whose other values stay', async () => {
    const overrides = bridge.avatar.motionOverrides;
    await overrides.set('si', { pools: {}, blend_in: { [PONDER_END]: 0.8, [IDLE]: 0.6 } });
    await mount();
    await toView('思考');
    const pane = await pick(node(PONDER_END));
    await click(within(pane).getByRole('button', { name: '恢复默认' }));
    await save();
    expect(await overrides.get('si')).toEqual({ pools: {}, blend_in: { [IDLE]: 0.6 } });
  });

  it('takes her proposal for a pool the pack leaves empty', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount();
    await toView('点击与进场');
    await waitFor(() => expect(trigger('点击脸颊')).toBeTruthy());
    const ins = await pick(trigger('点击脸颊'));
    await click(within(ins.querySelector<HTMLElement>(`[data-proposal="${PAT}"]`)!).getByRole('button', { name: '采纳' }));
    await save();
    expect(set.mock.lastCall![1].pools).toEqual({ 'click.cheek': [{ clip: PAT, weight: 1 }] });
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
    expect(unsaved()).toBe('');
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
