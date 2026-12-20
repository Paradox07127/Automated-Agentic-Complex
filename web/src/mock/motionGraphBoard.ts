// `board=1`: the motion graph the mockup's 动作编排 draws for `si` (the default demo's graph stays in motionGraph.ts), and the
// three unsaved changes it opens with.
import { demo } from '../pages/character/graph/demoSlot';
import { EMPTY_DRAFT, setBlend, setPool, type GraphDraft } from '../pages/character/graph/draft';
import type { MotionOverrides } from '../bridge';
import { hashQuery } from '../ui/pageQuery';

export const STAND = { start: 'stand', end: 'stand' };
export const SEATED = { start: 'sit', end: 'sit' };
export const edge = (from: string, to: string, kind: string, gap: number | null, blend_s = 0.25) => ({ id: `edge:${from}>${to}`, from, to, kind, gap, blend_s });

/** `board=1`: the mockup's 日常待机 graph for `si`: a three-part stretch, a spin she made, sitting down by the window, and an
 *  imported heart sign that starts standing after the seated loop, which leaves a missing stand-up. */
const named = (name: string) => ({ type: 'action', key: name, name, active: false });
const RELAX_B = 'relax_idle';
const SIT_B = 'sit_idle';
const STRETCH = 'stretch_start';
const STRETCH_LOOP = 'stretch_loop';
const STRETCH_END = 'stretch_end';
const B_SPIN = 'spin_gen';
const B_SIT_DOWN = 'sit_down';
const B_HEART = 'heart_mocap';
const T1 = { type: 'tier', key: 'idle.t1', group: 'daily', via: 'idle_tiers', stance: 'stand', active: true, after_s: [20, 40], interval_s: [120, 240], no_repeat: 2 };
const T2 = { type: 'tier', key: 'idle.t2', group: 'daily', via: 'idle_tiers', stance: 'sit', active: true, after_s: [40, 90], interval_s: [180, 300], no_repeat: 1 };
/** Game clips the library lists past its first few: 126 game clips in all, as the mockup counts them (four more draw the click and look pools). */
const FILLER = Array.from({ length: 119 }, (_, i) => ({
  name: `misc_${String(i + 1).padStart(3, '0')}`, group: 'unwired', length_s: 2, loop: false, origin: 'game', stance: STAND, uses: [], chains: [],
}));

export const BOARD_GRAPH = {
  schema: 'endfield-motion-graph/v1',
  character: 'si',
  package_key: 'si@1.0.0#0',
  crossfade_s: 0.25,
  groups: [
    { id: 'daily', title: '日常待机', parent: null },
    { id: 'base', title: '基础站姿与桥接', parent: null },
    { id: 'click', title: '点击与进场', parent: null },
    { id: 'unwired', title: '没接上的片段', parent: null },
  ],
  clips: [
    { name: RELAX_B, group: 'base', length_s: 2.4, loop: true, origin: 'game', stance: STAND, uses: [{ type: 'base', key: 'relax', group: 'base', active: true, hub: true }], chains: [] },
    { name: 'dialog_idle', group: 'base', length_s: 4, loop: true, origin: 'game', stance: STAND, uses: [{ type: 'base', key: 'dialog', group: 'base', active: true }], chains: [] },
    { name: SIT_B, group: 'base', length_s: 3, loop: true, origin: 'game', stance: SEATED, uses: [{ type: 'base', key: 'sit', group: 'base', active: true }], chains: [B_SIT_DOWN] },
    { name: 'floor_idle', group: 'base', length_s: 4, loop: true, origin: 'game', stance: { start: 'floor', end: 'floor' }, uses: [{ type: 'base', key: 'floor', group: 'base', active: true }], chains: [] },
    { name: 'stand_up', group: 'unwired', length_s: 1.1, loop: false, origin: 'game', stance: { start: 'sit', end: 'stand' }, uses: [named('起身')], chains: [] },
    { name: STRETCH, group: 'daily', length_s: 1.2, loop: false, origin: 'game', stance: STAND, uses: [{ ...T1, weight: 2 }, named('伸懒腰')], chains: [STRETCH] },
    { name: STRETCH_LOOP, group: 'daily', length_s: 1.6, loop: true, origin: 'game', stance: STAND, uses: [{ type: 'chain', key: STRETCH, group: 'daily', active: true }, named('伸懒腰')], chains: [STRETCH] },
    { name: STRETCH_END, group: 'daily', length_s: 1.4, loop: false, origin: 'game', stance: STAND, uses: [{ type: 'chain', key: STRETCH, group: 'daily', active: true }, named('伸懒腰')], chains: [STRETCH] },
    { name: 'watch', group: 'unwired', length_s: 2.4, loop: false, origin: 'game', stance: STAND, uses: [named('看手表')], chains: [] },
    { name: B_SIT_DOWN, group: 'daily', length_s: 1.6, loop: false, origin: 'game', stance: { start: 'stand', end: 'sit' }, uses: [{ type: 'activity', key: 'seat', group: 'daily', via: 'activities', active: true }, named('坐下')], chains: [B_SIT_DOWN] },
    ...FILLER,
    { name: B_HEART, group: 'daily', length_s: 3.2, loop: false, origin: 'imported', format: 'mocap', stance: STAND, uses: [{ ...T2, weight: 1 }, named('比心')], chains: [B_HEART] },
    { name: 'greet_mocap', group: 'unwired', length_s: 1.8, loop: false, origin: 'imported', stance: STAND, uses: [named('打招呼')], chains: [] },
    { name: B_SPIN, group: 'daily', length_s: 2.6, loop: false, origin: 'generated', stance: STAND, uses: [{ ...T1, weight: 1 }, named('转个圈')], chains: [B_SPIN] },
    { name: 'look_left', group: 'click', length_s: 1, loop: false, origin: 'game', stance: STAND, uses: [{ type: 'event', key: 'look.left', group: 'click', via: 'events', weight: 1, active: true }], chains: ['look_left'] },
    { name: 'click_once', group: 'click', length_s: 1.2, loop: false, origin: 'game', stance: STAND, uses: [{ type: 'event', key: 'click.single', group: 'click', via: 'events', weight: 1, active: true }], chains: ['click_once'] },
    { name: 'greet_back', group: 'click', length_s: 1.5, loop: false, origin: 'game', stance: STAND, uses: [{ type: 'event', key: 'user.greet', group: 'click', via: 'events', weight: 1, active: true }], chains: ['greet_back'] },
  ],
  edges: [
    edge(RELAX_B, STRETCH, 'start', 4),
    edge(STRETCH, STRETCH_LOOP, 'next', 3, 0.2),
    edge(STRETCH_LOOP, STRETCH_END, 'next', 5, 0.2),
    edge(STRETCH_END, RELAX_B, 'end', 6),
    edge(RELAX_B, B_SPIN, 'start', 7, 0.2),
    edge(B_SPIN, RELAX_B, 'end', 46),
    edge(RELAX_B, B_SIT_DOWN, 'start', 5),
    edge(B_SIT_DOWN, SIT_B, 'next', 2),
    edge(SIT_B, B_HEART, 'start', null),
    edge(B_HEART, RELAX_B, 'end', 6),
    ...['look_left', 'click_once', 'greet_back'].flatMap((c) => [edge(RELAX_B, c, 'start', 4), edge(c, RELAX_B, 'end', 4)]),
  ],
  chains: {
    [STRETCH]: [
      { clip: STRETCH, length_s: 1.2, loop: false, blend_in_s: 0.25 },
      { clip: STRETCH_LOOP, length_s: 1.6, loop: true, hold_range_s: [3, 5], blend_in_s: 0.2 },
      { clip: STRETCH_END, length_s: 1.4, loop: false, blend_in_s: 0.2 },
    ],
    [B_SPIN]: [{ clip: B_SPIN, length_s: 2.6, loop: false, blend_in_s: 0.2 }],
    [B_HEART]: [{ clip: B_HEART, length_s: 3.2, loop: false, blend_in_s: 0.25 }],
    [B_SIT_DOWN]: [{ clip: B_SIT_DOWN, length_s: 1.6, loop: false }, { clip: SIT_B, length_s: 3, loop: true, blend_in_s: 0.25 }],
    look_left: [{ clip: 'look_left', length_s: 1, loop: false }],
    click_once: [{ clip: 'click_once', length_s: 1.2, loop: false }],
    greet_back: [{ clip: 'greet_back', length_s: 1.5, loop: false }],
  },
};

/** The mockup's 未保存 3 处: 伸懒腰 drawn 3 to 1 against 转个圈 instead of 2 to 1, then 比心 and 转个圈 blended in over 0.30 and 0.25 s. */
const CHANGES: Array<(d: GraphDraft, stored: MotionOverrides) => GraphDraft> = [
  (d, stored) => setPool(d, stored, T1.key, [{ clip: STRETCH, weight: 3 }, { clip: B_SPIN, weight: 1 }]),
  (d, stored) => setBlend(d, stored, B_HEART, 0.3),
  (d, stored) => setBlend(d, stored, B_SPIN, 0.25),
];

Object.assign(demo, {
  opened: (stored: MotionOverrides) => {
    if (hashQuery().get('board') !== '1') return [];
    const out: GraphDraft[] = [];
    for (const f of CHANGES) out.push(f(out[out.length - 1] ?? EMPTY_DRAFT, stored));
    return out;
  },
});
