// 动作编排's structure edits: swapping a segment for a clip of the same stance and family, inserting before one or after the
// last, a loop's hold, gaps re-measured from the graph's 17 key-bone poses, and 保存 checking them before the rebuild.
import { focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { isDisabled } from './dom';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import type { ConfirmSpec, Toast } from '../../src/shell/feedback';
import { fixBlend, keyBoneGap, poseGap } from '../../src/pages/character/graph/chainEdit';
import { reasonText } from '../../src/pages/character/graph/chainReasons';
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

const cands = () => [...inspector().querySelectorAll<HTMLElement>('[data-cand]')];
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
  it('is the largest key-bone distance in cm to 0.1', () => {
    const a = pose(0);
    const b = pose(0).map((p, i) => (i === 3 ? [p[0]! + 3, p[1]! + 4, p[2]!] : i === 9 ? [p[0]!, p[1]!, p[2]! + 4.96] : p));
    expect(keyBoneGap(a, b)).toBe(5);
    expect(keyBoneGap(a, pose(0.04))).toBe(0);
    expect(keyBoneGap(a, pose(12.345))).toBe(12.3);
  });

  it('leaves a loop from its first frame and any other clip from its last, as motion_graph.py measured_gap does', () => {
    const g = { ...MOTION_GRAPH, poses: POSES } as unknown as MotionGraph;
    const ix = indexGraph(g);
    expect(poseGap(g, ix, PONDER_LOOP, FIDGET)).toBe(1);
    expect(poseGap(g, ix, PONDER, WAVE)).toBe(15);
    expect(poseGap(g, ix, PONDER, PAT)).toBeNull();
  });

  it('rounds a blend to the 0.05 s step exactly', () => {
    for (const s of [0.15, 0.3, 0.35, 0.6, 0.7, 1.2, 1.4]) expect(fixBlend(s)).toBe(s);
    expect(fixBlend(0.27)).toBe(0.25);
    expect(fixBlend(3)).toBe(2);
    expect(fixBlend(-1)).toBe(0);
  });

  it('names every reason motion_tool gives', () => {
    const reasons = ['bad_proposal', 'stale', 'bad_edit', 'unknown_clip:a', 'unknown_chain:a', 'bad_index', 'bad_hold', 'bad_blend',
      'source_return:a', 'cycle:a', 'no_return:a', 'stance_breaks:a>b', 'chain_key_lost:a', 'pool_pose_unmeasured:a',
      'pool_start_family_unbridged:a', 'pool_chain_end_off_base:a'];
    for (const r of reasons) expect(reasonText(r)).toMatch(/[一-鿿]/);
    expect(reasonText('something_new:a')).toBe('something_new:a');
  });
});

describe('动作编排 › 改结构', () => {
  it('swaps a segment for a clip of the same stance and family, nearest first, and re-measures its joints', async () => {
    await editPonder();
    // The first segment cannot be swapped.
    await pick(node(PONDER));
    expect(inspector().querySelector('[data-cand]')).toBeNull();
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    expect(cands().slice(0, 3).map((c) => c.dataset.cand)).toEqual([FIDGET, THINK, IDLE]);
    expect(cands().some((c) => c.dataset.cand!.includes('ponder'))).toBe(false);
    await click(within(cand(THINK)).getByRole('button', { name: '替换' }));
    expect(ponderNodes()).toEqual([PONDER, PONDER_LOOP, THINK]);
    expect(unsaved()).toContain('未保存 1 处');
    // Gaps show on the picked chain's wires: pick it again. Entry 12 (edge), 3.1 (edge), then the new joint measured from the poses: loop start 6 against THINK's 1.
    await pick(node(PONDER));
    expect(screen.getByRole('group', { name: '动作图' }).textContent).toContain('5 cm');
  });

  it('sets a loop\'s hold and inserts before a segment, checks both on 保存, then rebuilds once agreed', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    const request = vi.spyOn(bridge.agentd, 'request');
    await editPonder();
    await pick(node(PONDER_LOOP));
    const hold = within(inspector()).getByRole('slider', { name: `「${PONDER_LOOP}」保持秒数` });
    expect(hold.getAttribute('aria-valuenow')).toBe('2');
    // Half a second a step.
    for (let i = 0; i < 2; i++) await act(async () => void fireEvent.keyDown(hold, { key: 'ArrowRight' }));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    expect(ponderNodes()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]);
    const reads = request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length;
    await save();
    const edits = [
      { op: 'set', clip: PONDER_LOOP, hold: 3 },
      { op: 'insert', chain: PONDER, index: 1, clip: FIDGET },
    ];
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

  it('drops the check\'s problems once the edits they number change or pass', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    const refusal = { ok: false, problems: [{ edit: 0, reason: `stance_breaks:${FIDGET}>${PONDER_LOOP}` }], graph_changes: { chains_added: [], chains_removed: [], chains_changed: [] } };
    check.mockResolvedValueOnce(refusal);
    await editPonder();
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '前插' }));
    await save();
    expect(inspector().querySelector('[data-problem="refused"]')).not.toBeNull();
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(inspector().querySelector('[data-problem="refused"]')).toBeNull();
    await click(screen.getByRole('button', { name: '重做' }));
    expect(inspector().querySelector('[data-problem="refused"]')).toBeNull();
    // Refused again, then the same edits pass.
    check.mockResolvedValueOnce(refusal);
    await save();
    expect(inspector().querySelector('[data-problem="refused"]')).not.toBeNull();
    ask.mockImplementation(() => undefined);
    await save();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(inspector().querySelector('[data-problem="refused"]')).toBeNull();
  });

  it('names the chains the rebuild changes besides counting the edits', async () => {
    vi.spyOn(bridge.avatar.motionChain, 'check').mockResolvedValueOnce({ ok: true, problems: [], graph_changes: { chains_added: [], chains_removed: [], chains_changed: [PONDER, THINK] } });
    ask.mockImplementation(() => undefined);
    await editPonder();
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    await save();
    expect(ask.mock.lastCall![0].note).toContain(`改动 2 条链：${PONDER}和${THINK}`);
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

  it('takes ten steps of one blend back with one undo', async () => {
    // A game clip keeps the game's blend; an imported one can be tuned.
    await mount();
    await toView('点击与进场');
    await pick(node(PAT));
    const blend = within(inspector()).getByRole('slider', { name: '进入混合' });
    for (let i = 0; i < 10; i++) await act(async () => void fireEvent.keyDown(blend, { key: 'ArrowRight' }));
    expect(blend.getAttribute('aria-valuenow')).toBe('0.75');
    expect(unsaved()).toContain('未保存 1 处');
    await click(screen.getByRole('button', { name: '撤销' }));
    expect(unsaved()).toBe('');
    expect(isDisabled(screen.getByRole('button', { name: '撤销' }))).toBe(true);
  });

  it('inserts after the last segment of a chain of one from the clips within 8 cm', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    await editPonder();
    await pick(node(THINK));
    await openFold('可衔接片段');
    // THINK leaves at 1 cm, FIDGET starts at 5.
    const ghost = inspector().querySelector<HTMLElement>(`[data-ghost="${FIDGET}"]`)!;
    expect(ghost.textContent).toContain('4 cm');
    await click(within(ghost).getByRole('button', { name: '在其后插入' }));
    await save();
    expect(check.mock.lastCall![0].edits).toEqual([{ op: 'insert', chain: THINK, index: 1, clip: FIDGET }]);
  });

  it('applies no edit against a pack that changed since the edit was made, or one whose version it cannot read', async () => {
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
    cleanup();
    delete (MOTION_GRAPH as Record<string, unknown>).package_key;
    await editPonder();
    await pick(node(PONDER_END));
    await openFold('替换或前插');
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    await save();
    expect(toast).toHaveBeenLastCalledWith('无法读取角色包版本信息，无法校验或应用更改', { severity: 'warning' });
    expect(check).not.toHaveBeenCalled();
  });
});
