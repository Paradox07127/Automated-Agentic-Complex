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
const SIT_DOWN = 'sit_down_a';
const STAND_UP = 'stand_up_a';

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;
let ask: Mock<(s: ConfirmSpec) => void>;

const click = (el: Element) => act(async () => void fireEvent.click(el));
const canvas = () => screen.getByRole('group', { name: '动作图' });
const nodes = () => [...canvas().querySelectorAll<HTMLElement>('[data-node]')];
const node = (label: RegExp) => nodes().find((n) => label.test(n.getAttribute('aria-label') ?? ''))!;
const inspector = () => screen.getByRole('complementary', { name: '检视' });
const library = () => screen.getByRole('complementary', { name: '片段库' });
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
});

describe('动作编排 · 检视', () => {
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

  it('plays a segment on the timeline with her own blend into it, as the inspector shows and she plays it', async () => {
    vi.spyOn(bridge.avatar.motionOverrides, 'get').mockResolvedValue({ chains: {}, pools: {}, blend_in: { ponder_end: 1.5 } });
    const sequence = vi.spyOn(bridge.avatar.preview, 'sequence');
    await mount();
    await toView('思考');
    await click(node(/^ponder_end，/));
    await click(screen.getByRole('button', { name: '播放' }));
    await waitFor(() => expect(sequence).toHaveBeenCalled());
    const { clips, blend_s } = sequence.mock.calls[0]![0];
    expect(blend_s[clips.indexOf('ponder_end') - 1]).toBe(1.5);
  });

  it('saves a chain the pack leaves unwired as off once its switch is turned off', async () => {
    const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
    await mount();
    await toView('点击与进场');
    await click(node(/^挥手，/));
    const on = within(inspector()).getByRole('switch', { name: '所有动作池触发「挥手」时' });
    expect(on.getAttribute('aria-checked')).toBe('true');
    await click(on);
    expect(unsaved()).toContain('未保存 1 处');
    await click(screen.getByRole('button', { name: '保存' }));
    expect(set).toHaveBeenCalledWith('si', { chains: { wave_a: false }, pools: {}, blend_in: {} });
  });
});

describe('动作编排 · 检查', () => {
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

  it('gives the shell the timeline stage cell as the one preview layer, not the page under the opaque editor', async () => {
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
    const layers = document.querySelectorAll('[data-preview-layer]');
    expect(layers).toHaveLength(1);
    expect(layers[0]!.closest('[data-timeline]')).not.toBeNull();
  });
});
