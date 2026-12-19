// 动作编排, the full-window motion editor: the mock graph drawn as nodes and wires, the clip library, the inspector following
// the selection, the unsaved count and 保存, 检查 listing the missing transitions, filling one, and its entry outside 开发者模式.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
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
const wires = () => canvas().querySelectorAll('path[data-wire]');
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
    await toView('坐到窗边');
    expect(nodes()).toHaveLength(7);
    expect(wires()).toHaveLength(6);
    const gap = nodes().find((n) => n.dataset.shape === 'gap')!;
    expect(gap.getAttribute('aria-label')).toContain('缺过渡');
    expect(canvas().querySelectorAll('path[data-wire][data-state="missing"]')).toHaveLength(2);
  });
});

describe('动作编排 · 片段库', () => {
  it('filters by kind and by name, and has no MMD dance', async () => {
    await mount();
    expect(libItems()).toContain(STAND_UP);
    expect(libItems()).not.toContain('imported_vmd_dance_a');
    expect(library().textContent).not.toContain('舞蹈甲');
    await click(within(library()).getByRole('radio', { name: '触发' }));
    expect(libItems().length).toBeGreaterThan(0);
    expect(libItems().every((x) => x!.startsWith('pool:'))).toBe(true);
    await click(within(library()).getByRole('radio', { name: '全部' }));
    await act(async () => void fireEvent.change(within(library()).getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: 'ponder' } }));
    expect(libItems()).toEqual(['ponder_start', 'ponder_loop', 'ponder_end']);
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
    expect(within(inspector()).getByRole('heading', { level: 2 }).textContent).toBe('思考');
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

  it('fills the gap with a stand-up clip from the library, and saves it as an insert after the rebuild is agreed to', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    await mount();
    await toView('坐到窗边');
    await click(nodes().find((n) => n.dataset.shape === 'gap')!);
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
  it('is a tab of 动作 outside 开发者模式 and opens the editor over the whole page', async () => {
    setDevMode(false);
    const root = createRootRoute({ component: CharacterPage });
    const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&pane=motion'] }) });
    setNavRouter(router);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const tabs = await screen.findByRole('tablist', { name: '角色页签' });
    await click(within(tabs).getByRole('tab', { name: /动作编排/ }));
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
