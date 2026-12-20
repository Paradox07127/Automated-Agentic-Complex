// 动作编排's inspector: a game clip keeps the game's blend and hold, every pane shows the blend a clip plays with, a swap's
// badge, follow suggestions under the segment they follow, and gap fixes that are not in the chain yet.
import { act, cleanup, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MotionOverrides } from '../../src/bridge/protocol';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { reasonText } from '../../src/pages/character/graph/chainReasons';
import { isDisabled } from './dom';
import { canvas, click, FIDGET, IDLE, inspector, mount, node, nodes, openFold, PAT, pick, PONDER, PONDER_END, PONDER_LOOP, THINK, toView, unsaved, WAVE } from './graphPage';

const GAME_KEEPS = '游戏片段按游戏原本的时间播放';
const SIT = 'sit_a';
const SIT_DOWN = 'sit_down_a';
const STAND_UP = 'stand_up_a';

const pose = (dx: number) => Array.from({ length: 17 }, (_, i) => [dx, i * 10, 0]);
const still = (dx: number) => ({ start: pose(dx), end: pose(dx) });

let bridge: AgenticComplexBridge;

const slider = (name: string) => within(inspector()).queryByRole('slider', { name });
const holdSlider = () => slider(`「${PONDER_LOOP}」保持秒数`)!;
const reasonOf = (el: HTMLElement) => el.closest('[title]')?.getAttribute('title');
const storeBlend = (blend_in: Record<string, number>) =>
  vi.spyOn(bridge.avatar.motionOverrides, 'get').mockResolvedValue({ chains: {}, pools: {}, blend_in } as MotionOverrides);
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

describe('动作编排 › 游戏片段', () => {
  it('keeps a game loop\'s blend and hold, and says why, while its swap keys stay', async () => {
    Object.assign(MOTION_GRAPH, { poses: { [PONDER]: still(0), [PONDER_LOOP]: still(0), [PONDER_END]: still(3), [FIDGET]: still(1) } });
    await mount();
    await toView('思考');
    await pick(node(PONDER_LOOP));
    expect(slider('进入混合')).toBeNull();
    expect(isDisabled(holdSlider())).toBe(true);
    expect(reasonOf(holdSlider())).toBe(GAME_KEEPS);
    await openFold('替换或前插');
    const cand = inspector().querySelector<HTMLElement>(`[data-cand="${FIDGET}"]`)!;
    expect(isDisabled(within(cand).getByRole('button', { name: '替换' }))).toBe(false);
    expect(isDisabled(within(cand).getByRole('button', { name: '前插' }))).toBe(false);
    await openFold('可衔接片段');
    const ghost = inspector().querySelector<HTMLElement>('[data-ghost]')!;
    expect(isDisabled(within(ghost).getByRole('button', { name: '在其后插入' }))).toBe(false);
  });

  it('lets an imported clip\'s blend and hold be tuned', async () => {
    const loop = MOTION_GRAPH.clips.find((c) => c.name === PONDER_LOOP)!;
    loop.origin = 'imported';
    try {
      await mount();
      await toView('思考');
      await pick(node(PONDER_LOOP));
      expect(isDisabled(slider('进入混合')!)).toBe(false);
      expect(isDisabled(holdSlider())).toBe(false);
    } finally {
      loop.origin = 'game';
    }
  });

  it('lets a blend saved on a game clip be cleared', async () => {
    storeBlend({ [WAVE]: 0.8 });
    await mount();
    await toView('点击与进场');
    const pane = await pick(nodes().find((n) => n.dataset.node === `seg/${WAVE}/${WAVE}/0`)!);
    expect(pane.textContent).toContain('0.80 秒');
    await click(within(pane).getByRole('button', { name: '恢复默认' }));
    expect(unsaved()).toContain('未保存 1 处');
    expect(inspector().textContent).not.toContain('0.80 秒');
  });

  it('names agentd\'s refusal to retime a game clip', () => {
    expect(reasonText(`game_clip:${WAVE}`)).toBe(`「${WAVE}」是游戏片段，按游戏原本的时间播放`);
  });

  it('gives a locked blend slider its reason', async () => {
    await mount(undefined, { offline: true });
    await toView('点击与进场');
    await pick(node(PAT));
    const blend = slider('进入混合')!;
    expect(isDisabled(blend)).toBe(true);
    expect(reasonOf(blend)).toBe('角色进程未运行');
  });
});

describe('动作编排 › 混合', () => {
  it('shows a saved blend on the wire into the clip and on the return into it', async () => {
    storeBlend({ [PONDER_END]: 0.8, [IDLE]: 0.6 });
    await mount();
    await toView('思考');
    const wire = await pickWire('seg/ponder_start/ponder_loop/0:o>seg/ponder_start/ponder_end/0:i');
    expect(wire.textContent).toContain('0.8 秒');
    await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
    const back = await pick(nodes().find((n) => n.dataset.node === `back/${THINK}`)!);
    expect(back.querySelector('[data-inspector="back"]')!.textContent).toContain('0.6 秒');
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
    await click(within(document.body).getByRole('button', { name: '保存' }));
    expect(check.mock.lastCall![0].edits).toEqual([{ op: 'insert', chain: PONDER, index: 2, clip: FIDGET }]);
  });

  it('shows a held loop at the middle of its range', async () => {
    await mount();
    await toView('坐下与座位');
    await pick(node(SIT));
    expect(within(inspector()).getByRole('slider', { name: `「${SIT}」保持秒数` }).getAttribute('aria-valuenow')).toBe('4');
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
