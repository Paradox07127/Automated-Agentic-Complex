import { act, cleanup, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { isDisabled } from './dom';
import { canvas, click, FIDGET, IDLE, inspector, mount, node, nodes, openFold, pick, PONDER, PONDER_END, PONDER_LOOP, save, THINK, toView } from './graphPage';

const SIT_DOWN = 'sit_down_a';
const STAND_UP = 'stand_up_a';

const pose = (dx: number) => Array.from({ length: 17 }, (_, i) => [dx, i * 10, 0]);
const still = (dx: number) => ({ start: pose(dx), end: pose(dx) });

let bridge: AgenticComplexBridge;

const pickWire = async (id: string) => {
  const hit = canvas().querySelector<SVGElement>(`[data-hit][data-wire="${id}"]`)!;
  await act(async () => {
    fireEvent.pointerDown(hit, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(hit, { pointerId: 1, clientX: 10, clientY: 10 });
  });
  return inspector().querySelector<HTMLElement>('[data-inspector="wire"]')!;
};

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete (MOTION_GRAPH as Record<string, unknown>).poses;
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('动作编排 › 播放参数', () => {
  it('allows changing the hold of an imported loop', async () => {
    const loop = MOTION_GRAPH.clips.find((c) => c.name === PONDER_LOOP)!;
    const original = loop.origin;
    loop.origin = 'imported';
    try {
      const check = vi.spyOn(bridge.avatar.motionChain, 'check');
      await mount();
      await toView('思考');
      await pick(node(PONDER_LOOP));
      const hold = within(inspector()).getByRole('slider', { name: `「${PONDER_LOOP}」保持秒数` });
      expect(isDisabled(hold)).toBe(false);
      await act(async () => void fireEvent.change(hold, { target: { value: '3' } }));
      await save();
      expect(check.mock.lastCall?.[0].edits).toEqual([{ op: 'set', clip: PONDER_LOOP, hold: 3 }]);
    } finally {
      loop.origin = original;
    }
  });

  it('shows saved blends on both transitions and can clear just the game clip override', async () => {
    const overrides = bridge.avatar.motionOverrides;
    await overrides.set('si', { chains: {}, pools: {}, blend_in: { [PONDER_END]: 0.8, [IDLE]: 0.6 } });
    await mount();
    await toView('思考');
    const wire = await pickWire('seg/ponder_start/ponder_loop/0:o>seg/ponder_start/ponder_end/0:i');
    expect(wire.textContent).toContain('0.8 秒');
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    const back = await pick(nodes().find((n) => n.dataset.node === `back/${THINK}`)!);
    expect(back.querySelector('[data-inspector="back"]')!.textContent).toContain('0.6 秒');
    const pane = await pick(node(PONDER_END));
    await click(within(pane).getByRole('button', { name: '恢复默认' }));
    await save();
    expect((await overrides.get('si')).blend_in).toEqual({ [IDLE]: 0.6 });
  });
});

describe('动作编排 › 从图里拿掉', () => {
  it('stays off while another trigger draws the chain as its only entry, so the chain would stay in the graph', async () => {
    const uses = MOTION_GRAPH.clips.find((c) => c.name === PONDER)!.uses as Record<string, unknown>[];
    uses.push({ type: 'event', key: 'session.pondering', group: 'session.thinking', via: 'events', weight: 1, active: true });
    try {
      await mount();
      await toView('思考');
      const pane = await pick(node(PONDER));
      expect(isDisabled(within(pane).getByRole('button', { name: '从图里拿掉' }))).toBe(true);
    } finally {
      uses.pop();
    }
  });
});

describe('动作编排 › 候选', () => {
  it('badges a swap whose joint after is unmeasured as unmeasured', async () => {
    // ponder_start leaves at 5 cm; ponder_end has no pose, so every joint into it is unmeasured.
    Object.assign(MOTION_GRAPH, { poses: { [PONDER]: still(5), [PONDER_LOOP]: still(6), [FIDGET]: still(7) } });
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    await openFold('替换或前插');
    const cand = inspector().querySelector<HTMLElement>(`[data-cand="${FIDGET}"]`)!;
    expect(cand.textContent).toContain('未测');
    expect(cand.textContent).not.toContain('2 cm');
  });

  it('lists a follow suggestion under the segment it would follow', async () => {
    // FIDGET is 1 cm from where the loop is left and 5 cm from ponder_end's last frame.
    Object.assign(MOTION_GRAPH, { poses: { [PONDER]: still(0), [PONDER_LOOP]: { start: pose(6), end: pose(9) }, [PONDER_END]: still(0), [FIDGET]: still(5) } });
    const check = vi.spyOn(bridge.avatar.motionChain, 'check');
    await mount();
    await toView('思考');
    await pick(node(PONDER_END));
    expect(inspector().querySelector(`[data-ghost="${FIDGET}"]`)).toBeNull();
    await pick(node(PONDER_LOOP));
    await openFold('可衔接片段');
    const ghost = inspector().querySelector<HTMLElement>(`[data-ghost="${FIDGET}"]`)!;
    await click(within(ghost).getByRole('button', { name: '在其后插入' }));
    await save();
    expect(check.mock.lastCall![0].edits).toEqual([{ op: 'insert', chain: PONDER, index: 2, clip: FIDGET }]);
  });

  it('offers no gap fix the chain already plays', async () => {
    const chain = MOTION_GRAPH.chains[SIT_DOWN]!;
    chain.push({ clip: STAND_UP, length_s: 1.1, loop: false });
    try {
      await mount();
      await toView('坐下与座位');
      await pick(nodes().find((n) => n.dataset.shape === 'gap')!);
      expect(inspector().querySelector(`[data-fix="${STAND_UP}"]`)).toBeNull();
    } finally {
      chain.pop();
    }
  });
});
