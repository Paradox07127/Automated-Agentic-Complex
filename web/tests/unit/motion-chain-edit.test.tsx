import { focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { isDisabled } from './dom';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import type { ConfirmSpec, Toast } from '../../src/shell/feedback';
import { poseGap } from '../../src/pages/character/graph/chainEdit';
import { indexGraph } from '../../src/pages/character/graph/chainPath';
import type { MotionGraph } from '../../src/pages/character/graph/graph';
import { click, FIDGET, IDLE, inspector, mount, node, nodes, openFold, pick, PAT, PONDER, PONDER_END, PONDER_LOOP, save, THINK, toView, unsaved, WAVE } from './graphPage';

const KEY = 'si@1.2.42#0';

/** 17 key bones stacked 10 cm apart and moved `dx` cm sideways: two such poses are |dx₁ − dx₂| cm apart. */
const pose = (dx: number) => Array.from({ length: 17 }, (_, i) => [dx, i * 10, 0]);
const still = (dx: number) => ({ start: pose(dx), end: pose(dx) });
const POSES = {
  [IDLE]: still(0),
  [THINK]: still(1),
  [PONDER]: { start: pose(0), end: pose(5) },
  [PONDER_LOOP]: { start: pose(6), end: pose(9) },
  [PONDER_END]: { start: pose(7), end: pose(0) },
  [FIDGET]: still(5),
  [WAVE]: still(20),
};

let bridge: AgenticComplexBridge;
let toast: Mock<Toast>;
let ask: Mock<(s: ConfirmSpec) => void>;

const cand = (clip: string) => inspector().querySelector<HTMLElement>(`[data-cand="${clip}"]`)!;
const ponderNodes = () => nodes().filter((n) => n.dataset.node!.startsWith('seg/ponder_start/')).map((n) => n.getAttribute('aria-label')!.split('，')[0]);

async function editPonder() {
  await mount(toast, { ask });
  await toView('思考');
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
  const g = MOTION_GRAPH as Record<string, unknown>;
  delete g.poses;
  g.package_key = 'si@1.0.0#0';
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('gap 用 17 根关键骨骼重新量', () => {
  it('leaves a loop from its first frame and any other clip from its last, as motion_graph.py measured_gap does', () => {
    const g = { ...MOTION_GRAPH, poses: POSES } as unknown as MotionGraph;
    const ix = indexGraph(g);
    expect(poseGap(g, ix, PONDER_LOOP, FIDGET)).toBe(1);
    expect(poseGap(g, ix, PONDER, WAVE)).toBe(15);
    expect(poseGap(g, ix, PONDER, PAT)).toBeNull();
  });
});

describe('动作编排 › 改结构', () => {
  it('keeps a game loop\'s hold, inserts before a segment, checks it on 保存, then rebuilds once agreed', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    const request = vi.spyOn(bridge.agentd, 'request');
    await editPonder();
    await pick(node(PONDER_LOOP));
    const hold = within(inspector()).getByRole('slider', { name: `「${PONDER_LOOP}」保持秒数` });
    expect(hold.getAttribute('aria-valuenow')).toBe('2');
    expect(isDisabled(hold)).toBe(true);
    expect(within(inspector()).queryByRole('slider', { name: '进入混合' })).toBeNull();
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]);
    const reads = request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length;
    await save();
    const edits = [{ op: 'insert', chain: PONDER, index: 1, clip: FIDGET }];
    expect(check).toHaveBeenLastCalledWith({ schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: KEY, edits });
    expect(ask.mock.lastCall![0].note).toContain('1–2 分钟');
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ edits })));
    expect(toast).toHaveBeenLastCalledWith('已应用到角色包（版本 1.2.43）');
    await waitFor(() => expect(request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length).toBeGreaterThan(reads));
  });

  it('lists the check\'s problems under 检查 and does not rebuild', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    vi.spyOn(bridge.avatar.motionChain, 'check').mockResolvedValueOnce({
      ok: false,
      problems: [{ edit: 0, reason: `stance_breaks:${FIDGET}>${PONDER_LOOP}` }],
      graph_changes: { chains_added: [], chains_removed: [], chains_changed: [] },
    });
    await editPonder();
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    await save();
    expect(apply).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    const refused = inspector().querySelector<HTMLElement>('[data-problem="refused"]')!;
    expect(refused.textContent).toContain('fidget_a 与 ponder_loop 的姿态无法连续衔接');
  });

  it('shows why the rebuild was refused, and keeps the edits', async () => {
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockRejectedValueOnce({ code: 'chain_refused', detail: JSON.stringify([{ edit: 0, reason: `cycle:${PONDER}` }]) });
    await editPonder();
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    await save();
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('角色包未接受该项修改，具体原因列在「检查」里', { severity: 'danger' }));
    expect(inspector().querySelector('[data-problem="refused"]')!.textContent).toContain('以 ponder_start 起始的动作链会形成自身闭环');
    expect(unsaved()).toContain('未保存 1 处');
  });

  it('keeps undo for the structure edits after the override set is saved and the check refuses them', async () => {
    vi.spyOn(bridge.avatar.motionChain, 'check').mockResolvedValueOnce({ ok: false, problems: [{ edit: 0, reason: 'bad_index' }], graph_changes: { chains_added: [], chains_removed: [], chains_changed: [] } });
    await editPonder();
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    await pick(nodes().find((n) => n.dataset.shape === 'trigger')!);
    await click(within(inspector()).getAllByRole('button').find((b) => /的权重：增加$/.test(b.getAttribute('aria-label') ?? ''))!);
    expect(unsaved()).toContain('未保存 2 处');
    await save();
    await waitFor(() => expect(unsaved()).toContain('未保存 1 处'));
    const undo = screen.getByRole('button', { name: '撤销' });
    expect(isDisabled(undo)).toBe(false);
    await click(undo);
    expect(unsaved()).toBe('');
    expect(isDisabled(undo)).toBe(true);
  });

  it('holds undo, redo and leaving while the check runs, and asks nothing once the editor is gone', async () => {
    let pass!: (c: Awaited<ReturnType<typeof bridge.avatar.motionChain.check>>) => void;
    vi.spyOn(bridge.avatar.motionChain, 'check').mockReturnValueOnce(new Promise((r) => (pass = r)));
    const { unmount } = await mount(toast, { ask });
    await toView('思考');
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    await save();
    expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true);
    expect(isDisabled(screen.getByRole('button', { name: '重做' }))).toBe(true);
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    expect(ask).not.toHaveBeenCalled();
    unmount();
    await act(async () => pass({ ok: true, problems: [], graph_changes: { chains_added: [], chains_removed: [], chains_changed: [PONDER] } }));
    expect(ask).not.toHaveBeenCalled();
  });

  it('does not apply a pending edit to a replacement pack', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    const real = bridge.agentd.request.bind(bridge.agentd);
    const request = vi.spyOn(bridge.agentd, 'request');
    await editPonder();
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    const reads = request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length;
    // A motion import rebuilt the pack.
    request.mockImplementation(async (method, path, body) => {
      const r = await real(method, path, body);
      return String(path).endsWith('/motion-graph') ? ({ ...r, body: { ...(r.body as object), package_key: 'si@1.2.42#1733550000000000000' } } as typeof r) : r;
    });
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length).toBeGreaterThan(reads));
    await save();
    expect(toast).toHaveBeenLastCalledWith('角色包在编辑后已变更，请放弃当前修改后重新编辑', { severity: 'warning' });
    expect(check).not.toHaveBeenCalled();
    focusManager.setFocused(undefined);
    request.mockRestore();
  });

  it('offers 恢复角色包原样 for changed chains only, holds it while edits wait, and reads the graph again after it', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    const real = bridge.agentd.request.bind(bridge.agentd);
    const answer = { edited: false };
    const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      const r = await real(method, path, body);
      return String(path).endsWith('/motion-graph') ? ({ ...r, body: { ...(r.body as object), chains_edited: answer.edited } } as typeof r) : r;
    });
    const button = () => screen.queryByRole('button', { name: '恢复角色包原样' });
    await editPonder();
    expect(button()).toBeNull();
    cleanup();
    answer.edited = true;
    await editPonder();
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    expect(isDisabled(button()!)).toBe(true);
    await click(screen.getByRole('button', { name: '撤销' }));
    answer.edited = false;
    await click(button()!);
    expect(ask.mock.lastCall![0]).toMatchObject({ title: '恢复角色包原样？', danger: true });
    expect(apply).toHaveBeenCalledExactlyOnceWith({ schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: KEY, edits: [{ op: 'restore' }] });
    await waitFor(() => expect(button()).toBeNull());
    expect(toast).toHaveBeenLastCalledWith('动作链已恢复为角色包原样');
    request.mockRestore();
  });
});
