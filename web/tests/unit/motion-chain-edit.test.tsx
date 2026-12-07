// 编排 → 编辑结构: picking a segment or a 「+」, swapping and inserting clips from the candidate list, gaps re-measured from the
// graph's 17 key-bone poses, the hold, 检查, and 「应用到角色包（重建）」 with its confirmation and its failures.
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import type { Toast } from '../../src/features/character/feedback';
import { keyBoneGap, poseGap } from '../../src/pages/character/motions/chainEdit';
import { reasonText } from '../../src/pages/character/motions/chainReasons';
import { indexGraph } from '../../src/pages/character/motions/chainPath';
import type { MotionGraph } from '../../src/pages/character/motions/graph';
import { click, detail, FIDGET, IDLE, mount, openChain, PAT, PONDER, PONDER_END, PONDER_LOOP, RELAX, THINK, TO_RELAX, WAVE, row, save, setWeight, weight } from './chainPage';
import { createQueryClient } from '../../src/data/queryClient';
import { MOTIONS } from '../../src/mock/character';
import { Commit, type CommitProps } from '../../src/pages/character/Commit';
import { ChainEditBar } from '../../src/pages/character/motions/ChainEditBar';
import { fixBlend } from '../../src/pages/character/motions/ChainStrip';
import { MotionSettings } from '../../src/pages/character/motions/MotionSettings';
import { useMotions } from '../../src/pages/character/useMotions';

const SHA = 'ab'.repeat(32);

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

const seg = (clip: string) => detail().querySelector<HTMLElement>(`[data-seg="${clip}"]`)!;
const segs = () => [...detail().querySelectorAll<HTMLElement>('[data-seg]')].map((s) => s.dataset.seg);
const gaps = () => [...detail().querySelectorAll<HTMLElement>('[data-joint]')].map((j) => j.children[2]!.textContent);
const cands = () => [...detail().querySelectorAll<HTMLElement>('[data-cand]')];
const cand = (clip: string) => detail().querySelector<HTMLElement>(`[data-cand="${clip}"]`)!;
const band = () => screen.getByRole('group', { name: '结构提案' });

async function edit(key: string) {
  await mount(toast);
  await openChain(key);
  await click(within(detail()).getByRole('button', { name: '编辑结构' }));
}

beforeEach(() => {
  Object.assign(MOTION_GRAPH, { poses: POSES, package_sha256: SHA });
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  toast = vi.fn<Toast>();
});
afterEach(() => {
  cleanup();
  const g = MOTION_GRAPH as Record<string, unknown>;
  delete g.poses;
  g.package_sha256 = 'a'.repeat(64);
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
});

describe('编辑结构', () => {
  it('swaps a picked segment for a clip of the same stance and family, nearest first, and re-measures its joints', async () => {
    await edit(PONDER);
    // The first segment cannot be swapped: the pick starts on the second.
    expect(seg(PONDER_LOOP).getAttribute('aria-pressed')).toBe('true');
    expect(seg(PONDER).tagName).toBe('DIV');
    await click(seg(PONDER_END));
    expect(detail().textContent).toContain('第 3 段：替换或在前方插入');
    expect(cands().slice(0, 3).map((c) => [c.dataset.cand, c.children[1]!.textContent])).toEqual([
      [FIDGET, '前 1 cm'],
      [THINK, '前 5 cm'],
      [IDLE, '前 6 cm'],
    ]);
    // Unmeasured last, by name; clips already in the chain are not offered.
    expect(cands().slice(-3).map((c) => c.dataset.cand)).toEqual([PAT, RELAX, TO_RELAX]);
    expect(cands().some((c) => c.dataset.cand!.includes('dialog_state_think'))).toBe(false);
    await click(within(cand(THINK)).getByRole('button', { name: '替换' }));
    expect(segs()).toEqual([PONDER, PONDER_LOOP, THINK]);
    expect(seg(THINK).hasAttribute('data-new')).toBe(true);
    // Entry 12 (edge), 3.1 (edge), then the new joint measured from the poses: loop start 6 against THINK's 1.
    expect(gaps().slice(0, 3)).toEqual(['12 cm', '3.1 cm', '5 cm']);
    expect(band().textContent).toContain('结构提案 │ 1 处');
  });

  it('inserts before the segment a 「+」 picks and previews the proposed sequence', async () => {
    const sequence = vi.spyOn(bridge.avatar.preview, 'sequence').mockResolvedValue(true);
    await edit(PONDER);
    await click(within(detail()).getByRole('button', { name: '在「dialog_state_think_loop」前插入' }));
    await click(within(cand(FIDGET)).getByRole('button', { name: '在此前插入' }));
    expect(segs()).toEqual([PONDER, FIDGET, PONDER_LOOP, PONDER_END]);
    expect(gaps().slice(0, 4)).toEqual(['12 cm', '0 cm', '1 cm', '0.4 cm']);
    await click(within(detail()).getByRole('button', { name: /舞台预览/ }));
    expect(sequence).toHaveBeenLastCalledWith({ clips: [PONDER, FIDGET, PONDER_LOOP, PONDER_END], blend_s: [0.25, 0.25, 0.25] });
  });

  it('sets a loop’s hold, checks the proposal and lists its problems in Chinese beside their segments', async () => {
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    await edit(PONDER);
    const hold = within(detail()).getByRole('spinbutton', { name: '「dialog_state_think_loop」保持秒数' }) as HTMLInputElement;
    expect(hold.value).toBe('2.0');
    await act(async () => {
      fireEvent.change(hold, { target: { value: '3' } });
      fireEvent.blur(hold);
    });
    await click(within(cand(FIDGET)).getByRole('button', { name: '在此前插入' }));
    await click(within(band()).getByRole('button', { name: '检查' }));
    expect(check).toHaveBeenLastCalledWith({
      schema: 'endfield-motion-chain-proposal/v1',
      character: 'si',
      package_sha256: SHA,
      edits: [
        { op: 'set', clip: PONDER_LOOP, hold: 3 },
        { op: 'insert', chain: PONDER, index: 1, clip: FIDGET },
      ],
    });
    expect(band().textContent).toContain('检查通过，将修改 1 条动作链');
    check.mockResolvedValueOnce({
      ok: false,
      problems: [
        { edit: 1, reason: `stance_breaks:${FIDGET}>${PONDER_LOOP}` },
        { edit: 0, reason: 'bad_hold' },
        { edit: null, reason: `no_return:${PONDER}` },
      ],
      graph_changes: { chains_added: [], chains_removed: [], chains_changed: [] },
    });
    await click(within(band()).getByRole('button', { name: '检查' }));
    expect(seg(FIDGET).textContent).toContain('idle_fidget_01 与 dialog_state_think_loop 的姿态无法连续衔接');
    expect(seg(PONDER_LOOP).textContent).toContain('保持时长仅适用于循环段，且不可小于 0');
    expect(band().querySelector('[data-problems]')!.textContent).toContain('以 dialog_state_think_start 起始的动作链末端无法回到起始站姿');
  });

  it('names every reason motion_tool gives in Chinese', () => {
    const reasons = ['bad_proposal', 'stale', 'bad_edit', 'unknown_clip:a', 'unknown_chain:a', 'bad_index', 'bad_hold', 'bad_blend',
      'source_return:a', 'cycle:a', 'no_return:a', 'stance_breaks:a>b', 'chain_key_lost:a', 'pool_pose_unmeasured:a',
      'pool_start_family_unbridged:a', 'pool_chain_end_off_base:a'];
    for (const r of reasons) expect(reasonText(r)).toMatch(/[一-鿿]/);
    expect(reasonText('something_new:a')).toBe('something_new:a');
  });

  it('asks before rebuilding the pack, then applies the proposal and reads the graph again', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    const request = vi.spyOn(bridge.agentd, 'request');
    await edit(PONDER);
    await click(seg(PONDER_END));
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    await click(within(band()).getByRole('button', { name: '应用到角色包（重建）' }));
    const dialog = screen.getByRole('dialog', { name: '应用到角色包（重建）' });
    expect(dialog.textContent).toContain('1–2 分钟');
    expect(dialog.textContent).toContain('重新加载');
    expect(apply).not.toHaveBeenCalled();
    const reads = request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length;
    await click(within(dialog).getByRole('button', { name: '重建' }));
    expect(apply).toHaveBeenLastCalledWith({
      schema: 'endfield-motion-chain-proposal/v1',
      character: 'si',
      package_sha256: SHA,
      edits: [{ op: 'replace', chain: PONDER, index: 2, clip: FIDGET }],
    });
    expect(toast).toHaveBeenLastCalledWith('已应用到角色包（版本 1.2.43）');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length).toBeGreaterThan(reads);
    expect(screen.queryByRole('group', { name: '结构提案' })).toBeNull();
  });

  it('shows why the rebuild was refused, on the segment when the tool names its edit', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply').mockRejectedValueOnce({
      code: 'chain_refused',
      detail: JSON.stringify([{ edit: 0, reason: `cycle:${PONDER}` }]),
    });
    await edit(PONDER);
    await click(seg(PONDER_END));
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    await click(within(band()).getByRole('button', { name: '应用到角色包（重建）' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' }));
    expect(apply).toHaveBeenCalledTimes(1);
    expect(within(band()).getByRole('alert').textContent).toContain('角色包未接受该项修改，具体原因已标注于对应段旁');
    expect(seg(FIDGET).textContent).toContain('以 dialog_state_think_start 起始的动作链会形成自身闭环');
    apply.mockRejectedValueOnce({ code: 'stale', detail: '[{"edit": null, "reason": "stale"}]' });
    await click(within(band()).getByRole('button', { name: '应用到角色包（重建）' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' }));
    expect(within(band()).getByRole('alert').textContent).toContain('角色包在编辑后已发生变更，请放弃本次修改后重新编辑');
    await click(within(band()).getByRole('button', { name: '放弃改动' }));
    expect(segs()).toEqual([PONDER, PONDER_LOOP, PONDER_END]);
    expect(within(band()).queryByRole('alert')).toBeNull();
  });

  it('applies no edit against a pack that changed since the edit was made, and says so', async () => {
    const apply = vi.spyOn(bridge.avatar.motionChain, 'apply');
    const real = bridge.agentd.request.bind(bridge.agentd);
    const request = vi.spyOn(bridge.agentd, 'request');
    await edit(PONDER);
    await click(seg(PONDER_END));
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    const reads = request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length;
    // A motion import rebuilt the pack.
    request.mockImplementation(async (method, path, body) => {
      const r = await real(method, path, body);
      return String(path).endsWith('/motion-graph') ? ({ ...r, body: { ...(r.body as object), package_sha256: 'cd'.repeat(32) } } as typeof r) : r;
    });
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(request.mock.calls.filter((c) => String(c[1]).endsWith('/motion-graph')).length).toBeGreaterThan(reads));
    await waitFor(() => expect(band().textContent).toContain('角色包在编辑后已变更，请放弃当前修改后重新编辑'));
    await click(within(band()).getByRole('button', { name: '应用到角色包（重建）' }));
    const dialog = screen.queryByRole('dialog');
    if (dialog) await click(within(dialog).getByRole('button', { name: '重建' }));
    expect(apply).not.toHaveBeenCalled();
    focusManager.setFocused(undefined);
  });

  it('takes no new edit while an apply is out', async () => {
    let answer!: () => void;
    vi.spyOn(bridge.avatar.motionChain, 'apply').mockImplementationOnce(
      (p) => new Promise((r) => (answer = () => r({ ok: true, character: p.character, version: '1.2.43' }))),
    );
    await edit(PONDER);
    await click(seg(PONDER_END));
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    await click(within(band()).getByRole('button', { name: '应用到角色包（重建）' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' }));
    for (const b of within(detail().querySelector<HTMLElement>('[data-candidates]')!).getAllByRole('button', { name: '替换' })) {
      expect((b as HTMLButtonElement).disabled).toBe(true);
    }
    await act(async () => answer());
  });

  it('greys out 检查 and 应用 when the graph does not name the pack it was read from', async () => {
    delete (MOTION_GRAPH as Record<string, unknown>).package_sha256;
    await edit(PONDER);
    await click(within(cand(FIDGET)).getByRole('button', { name: '替换' }));
    expect((within(band()).getByRole('button', { name: '检查' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(band()).getByRole('button', { name: '应用到角色包（重建）' }) as HTMLButtonElement).disabled).toBe(true);
    expect(band().textContent).toContain('无法获取当前角色包版本校验值，无法检查或应用');
  });
});

describe('chain structure, switching and saving', () => {
  const pose = (dx: number) => Array.from({ length: 17 }, (_, i) => [dx, i * 10, 0]);
  const still = (dx: number) => ({ start: pose(dx), end: pose(dx) });
  const POSES = {
    [IDLE]: still(0),
    [THINK]: still(1),
    [PONDER]: { start: pose(0), end: pose(5) },
    [PONDER_LOOP]: { start: pose(6), end: pose(9) },
    [PONDER_END]: { start: pose(7), end: pose(0) },
    [FIDGET]: still(5),
  };

  let bridge: AgenticComplexBridge;
  let toast: Mock<Toast>;

  const segs = () => [...detail().querySelectorAll<HTMLElement>('[data-seg]')].map((s) => s.dataset.seg);
  const ghost = (clip: string) => detail().querySelector<HTMLElement>(`[data-ghost="${clip}"]`);
  const band = () => screen.getByRole('group', { name: '结构提案' });

  async function edit(key: string) {
    await mount(toast);
    await openChain(key);
    await click(within(detail()).getByRole('button', { name: '编辑结构' }));
  }

  /** Mounts with a client the test holds, `voice_a`'s graph read as `graphOf(si's)`. */
  async function mountSwitchable(graphOf: (g: MotionGraph) => MotionGraph = (g) => g) {
    const real = bridge.agentd.request.bind(bridge.agentd);
    const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      const other = path.includes('/characters/voice_a/');
      const r = await real(method, other ? path.replace('/characters/voice_a/', '/characters/si/') : path, body);
      return other && path.endsWith('/motion-graph') ? ({ ...r, body: graphOf(r.body as MotionGraph) } as typeof r) : r;
    });
    const qc = createQueryClient();
    const page = (character: string) => (
      <QueryClientProvider client={qc}>
        <MotionSettings character={character} switching={false} offline={false} toast={toast} />
      </QueryClientProvider>
    );
    const { rerender } = render(page('si'));
    await screen.findByRole('radiogroup', { name: '池子类型' });
    return async () => {
      await bridge.character.switchTo('voice_a');
      await act(async () => void rerender(page('voice_a')));
      await waitFor(() => {
        expect(request.mock.calls.some((c) => c[1] === '/characters/voice_a/motion-graph')).toBe(true);
        expect(screen.queryByRole('status', { name: '正在读取动作' })).toBeNull();
        screen.getByRole('radiogroup', { name: '池子类型' });
      });
    };
  }

  beforeEach(() => {
    Object.assign(MOTION_GRAPH, { poses: POSES });
    bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    toast = vi.fn<Toast>();
  });
  afterEach(() => {
    cleanup();
    delete (MOTION_GRAPH as Record<string, unknown>).poses;
    delete window.agenticComplex;
    vi.restoreAllMocks();
  });

  describe('编辑结构 on a chain of one segment', () => {
    it('has a trailing 「+」 and lists the clips that can follow it', async () => {
      await edit(THINK);
      expect(segs()).toEqual([THINK]);
      const plus = within(detail()).getByRole('button', { name: '在「customized_state_think_start」后插入' });
      expect(plus.getAttribute('aria-pressed')).toBe('true');
      expect(ghost(FIDGET)).not.toBeNull();
      expect(detail().querySelector('[data-candidates]')!.textContent).not.toContain('段间的橙色 +');
    });

    it('measures the ghosts from the chain’s own last segment, not the stance it rests on, and inserts before that stance', async () => {
      const check = vi.spyOn(bridge.avatar.motionChain, 'check');
      await edit(THINK);
      // THINK leaves at 1 cm, FIDGET starts at 5: 4 cm after segment 1 (IDLE would give 5 cm after segment 2).
      expect(ghost(FIDGET)!.textContent).toContain('接在第 1 段后 │ 4 cm');
      await click(within(ghost(FIDGET)!).getByRole('button', { name: '在其后插入' }));
      expect(segs()).toEqual([THINK, FIDGET]);
      await click(within(band()).getByRole('button', { name: '检查' }));
      expect(check.mock.lastCall![0].edits).toEqual([{ op: 'insert', chain: THINK, index: 1, clip: FIDGET }]);
    });

    it('picks the slot after the last segment of a longer chain from its trailing 「+」', async () => {
      await edit(PONDER);
      await click(within(detail()).getByRole('button', { name: '在「dialog_state_think_end」后插入' }));
      expect(within(detail()).getByRole('button', { name: '在「dialog_state_think_end」后插入' }).getAttribute('aria-pressed')).toBe('true');
      expect(detail().querySelector('[data-cand]')).toBeNull();
      expect(ghost(FIDGET)).not.toBeNull();
    });
  });

  describe('a character switch on 编排', () => {
    it('leaves 事件反应 for a character whose pack has no event pools', async () => {
      const switchTo = await mountSwitchable((g) => ({ ...g, clips: g.clips.map((c) => ({ ...c, uses: c.uses.filter((u) => u.type !== 'event') })) }));
      await click(screen.getByRole('radio', { name: /^事件反应/ }));
      await switchTo();
      expect(screen.getByRole('radio', { name: /^待机/ }).getAttribute('aria-checked')).toBe('true');
      expect(document.body.textContent).not.toContain('当前角色包中没有可编辑的动作池');
    });

    it('drops the unsaved draft, the open chain and the structure edits of the character left', async () => {
      const set = vi.spyOn(bridge.avatar.motionOverrides, 'set');
      const switchTo = await mountSwitchable();
      await setWeight(FIDGET, '7');
      await openChain(PONDER);
      await click(within(detail()).getByRole('button', { name: '编辑结构' }));
      await click(within(detail()).getByRole('button', { name: '在「dialog_state_think_loop」前插入' }));
      await switchTo();
      expect(document.querySelector('[data-chain-detail]')).toBeNull();
      expect(screen.queryByRole('group', { name: '结构提案' })).toBeNull();
      expect(screen.getByRole('group', { name: '保存动作设置' }).textContent).toContain('已保存');
      expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
      expect(set).not.toHaveBeenCalled();
    });
  });

  describe('保存 in flight', () => {
    it('holds the draft inputs until the avatar answers, so no edit is dropped', async () => {
      let answer!: () => void;
      vi.spyOn(bridge.avatar.motionOverrides, 'set').mockImplementationOnce(
        () => new Promise((resolve) => (answer = () => resolve({ applied: { chains: 0, pools: 1, blend_in: 0 }, adjusted: [] }))),
      );
      await mount(toast);
      await setWeight(FIDGET, '7');
      await save();
      expect(weight(FIDGET).disabled).toBe(true);
      await act(async () => answer());
      expect(weight(FIDGET).disabled).toBe(false);
      expect(row(FIDGET)).toBeTruthy();
    });
  });

  describe('the action-switch save', () => {
    const nod = MOTIONS.find((a) => a.id === 'nod')!;
    const stretch = MOTIONS.find((a) => a.id === 'stretch')!;
    const hook = () =>
      renderHook((p: { actions: typeof MOTIONS }) => useMotions({ character: 'si', actions: p.actions, toast }), { initialProps: { actions: MOTIONS } });

    it('keeps a switch changed while an earlier save is in flight, and sends the character it shows', async () => {
      let answer!: (r: { switches: Record<string, boolean>; adjusted: [] }) => void;
      const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockImplementation(() => new Promise((r) => (answer = r)));
      const { result } = hook();
      act(() => result.current.toggle(nod, false));
      act(() => result.current.save());
      act(() => result.current.toggle(stretch, false));
      expect(set).toHaveBeenCalledWith('si', { nod: false });
      await act(async () => answer({ switches: { nod: false }, adjusted: [] }));
      expect(result.current.changed).toEqual({ stretch: false });
      expect(result.current.value(nod)).toBe(false);
    });

    it('a switch flipped off and on again saves as flipped: it stays on, and saving, until the last save answers', async () => {
      const answers: Array<(r: { switches: Record<string, boolean>; adjusted: [] }) => void> = [];
      vi.spyOn(bridge.avatar, 'setActionSwitches').mockImplementation(() => new Promise((r) => answers.push(r)));
      const { result } = hook();
      act(() => result.current.apply(nod, false));
      act(() => result.current.apply(nod, true));
      await act(async () => answers[0]!({ switches: { nod: false }, adjusted: [] }));
      expect(result.current.value(nod)).toBe(true);
      expect(result.current.saving).toBe(true);
      await act(async () => answers[1]!({ switches: { nod: true }, adjusted: [] }));
      expect(result.current.value(nod)).toBe(true);
      expect(result.current.saving).toBe(false);
    });

    it('does not send a draft switch of an action that is gone', async () => {
      const set = vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: {}, adjusted: [] });
      const { result, rerender } = hook();
      act(() => result.current.toggle(nod, false));
      act(() => result.current.toggle(stretch, false));
      rerender({ actions: MOTIONS.filter((a) => a.id !== 'nod') });
      expect(result.current.changed).toEqual({ stretch: false });
      await act(async () => result.current.save());
      expect(set).toHaveBeenCalledWith('si', { stretch: false });
    });

    it('shows a fresh read of the actions over what an earlier save answered', async () => {
      vi.spyOn(bridge.avatar, 'setActionSwitches').mockResolvedValue({ switches: { nod: false }, adjusted: [] });
      const { result, rerender } = hook();
      act(() => result.current.toggle(nod, false));
      await act(async () => result.current.save());
      expect(result.current.value(nod)).toBe(false);
      // Turned back on from the tray, then read again.
      rerender({ actions: MOTIONS.map((a) => (a.id === 'nod' ? { ...a, enabled: true } : a)) });
      expect(result.current.value(nod)).toBe(true);
    });

    it('turns 撤销 and 保存 off while the host switches characters', () => {
      const props: CommitProps = {
        offline: false, lock: '切换中 │ 输入暂停', changes: [{ label: '点头附和', on: false }], saving: false, onUndo: vi.fn(), onSave: vi.fn(), speed: '1',
        onSpeed: vi.fn(), oneSpeed: false, blocked: null, onPlay: vi.fn(), loop: false, onLoop: vi.fn(), canLoop: false, looping: false, onStop: vi.fn(), progress: null,
      };
      render(<Commit {...props} />);
      expect(screen.getByRole('button', { name: '保存' }).getAttribute('aria-disabled')).toBe('true');
      expect(screen.getByRole('button', { name: '撤销' }).getAttribute('aria-disabled')).toBe('true');
    });
  });

  describe('blend wedge', () => {
    it('rounds to the 0.05 s step exactly', () => {
      for (const s of [0.15, 0.3, 0.35, 0.6, 0.7, 1.2, 1.4]) expect(fixBlend(s)).toBe(s);
      expect(fixBlend(0.27)).toBe(0.25);
      expect(fixBlend(3)).toBe(2);
      expect(fixBlend(-1)).toBe(0);
    });

    it('comes back to where a drag started once it has moved', async () => {
      await mount(toast);
      await openChain(PONDER);
      const wedge = () => within(detail()).getByRole('button', { name: /^进入「dialog_state_think_loop」的衔接/ });
      await act(async () => {
        fireEvent.pointerDown(wedge(), { pointerId: 1, clientX: 100 });
        fireEvent.pointerMove(wedge(), { pointerId: 1, clientX: 120 });
      });
      expect(wedge().textContent).toContain('0.45 s');
      await act(async () => void fireEvent.pointerMove(wedge(), { pointerId: 1, clientX: 101 }));
      expect(wedge().textContent).toContain('0.25 s');
      await act(async () => void fireEvent.pointerUp(wedge(), { pointerId: 1, clientX: 101 }));
    });
  });

  describe('重建 confirmation', () => {
    it('does not rebuild when the avatar went offline while it was open', async () => {
      const onApply = vi.fn();
      const props = { n: 1, busy: null, outcome: null, general: [], onCheck: () => {}, onApply, onDiscard: () => {} };
      const { rerender } = render(<ChainEditBar {...props} block={null} />);
      await click(screen.getByRole('button', { name: '应用到角色包（重建）' }));
      rerender(<ChainEditBar {...props} block="角色未运行" />);
      await click(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' }));
      expect(onApply).not.toHaveBeenCalled();
    });
  });
});
