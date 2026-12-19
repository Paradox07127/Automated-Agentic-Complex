// GET /characters/:character_id/motion-graph (C6): a small `endfield-motion-graph/v1` for `si`; `voice_a` has a pack without one.
import { CHARACTERS, hashParam } from './fixtures';
import type { MockRoute } from './types';

const THINK = 'think_a';
const IDLE = 'idle_a';
const RELAX = 'relax_a';
const TO_RELAX = 'relax_in_a';
const PONDER = 'ponder_start';
const PONDER_LOOP = 'ponder_loop';
const PONDER_END = 'ponder_end';
const PAT = 'pat_a';
const WAVE = 'wave_a';
const FIDGET = 'fidget_a';
const SIT = 'sit_a';
const SIT_DOWN = 'sit_down_a';
const HEART = 'heart_a';
const STAND_UP = 'stand_up_a';
const SPIN = 'spin_gen_a';
const DANCE = 'imported_vmd_dance_a';

const STAND = { start: 'stand', end: 'stand' };
const SEATED = { start: 'sit', end: 'sit' };
const edge = (from: string, to: string, kind: string, gap: number | null, blend_s = 0.25) => ({ id: `edge:${from}>${to}`, from, to, kind, gap, blend_s });

export const MOTION_GRAPH = {
  schema: 'endfield-motion-graph/v1',
  character: 'si',
  package_key: 'si@1.0.0#0',
  crossfade_s: 0.25,
  runtime: { excluded_families: { value: [], source: 'ActorMotionPolicy.excludedFamilies' } },
  groups: [
    { id: 'base', title: '基础站姿与桥接', parent: null },
    { id: 'session.thinking', title: '思考', parent: 'session' },
    { id: 'click', title: '点击与进场', parent: null },
    { id: 'idle', title: '空闲各档', parent: null },
    { id: 'seat', title: '坐到窗边', parent: null },
  ],
  clips: [
    {
      name: IDLE, group: 'base', length_s: 4, loop: true, origin: 'game', stance: STAND,
      uses: [{ type: 'base', key: 'dialog', group: 'base', active: true, hub: true }], chains: [THINK],
    },
    {
      name: THINK, group: 'session.thinking', length_s: 1.2, loop: false, next: IDLE, origin: 'game', stance: STAND,
      uses: [{ type: 'event', key: 'session.thinking', group: 'session.thinking', via: 'events', weight: 1, active: true }], chains: [THINK],
    },
    {
      name: RELAX, group: 'base', length_s: 3, loop: true, origin: 'game', stance: STAND,
      uses: [{ type: 'base', key: 'relax', group: 'base', active: true }], chains: [TO_RELAX],
    },
    {
      name: TO_RELAX, group: 'base', length_s: 0.8, loop: false, next: RELAX, origin: 'game', stance: STAND,
      uses: [{ type: 'bridge', key: 'dialog>relax', group: 'base', active: true }], chains: [TO_RELAX],
    },
    {
      name: PONDER, group: 'session.thinking', length_s: 1.5, loop: false, next: PONDER_LOOP, origin: 'game', stance: STAND,
      uses: [
        { type: 'event', key: 'session.thinking', group: 'session.thinking', via: 'events', weight: 2, active: true },
        { type: 'activity', key: 'think', group: 'session.thinking', via: 'activities', active: true, moods: ['calm'] },
      ],
      chains: [PONDER],
    },
    {
      name: PONDER_LOOP, group: 'session.thinking', length_s: 2, loop: true, next: PONDER_END, origin: 'game', stance: STAND,
      uses: [{ type: 'chain', key: PONDER, group: 'session.thinking', active: true }], chains: [PONDER],
    },
    {
      name: PONDER_END, group: 'session.thinking', length_s: 1.1, loop: false, origin: 'game', stance: STAND,
      uses: [{ type: 'chain', key: PONDER, group: 'session.thinking', active: true }], chains: [PONDER],
    },
    {
      name: PAT, group: 'click', length_s: 2.2, loop: false, origin: 'imported', stance: STAND,
      uses: [{ type: 'event', key: 'click.head', group: 'click', via: 'events', weight: 1, active: true }], chains: [PAT],
    },
    {
      name: WAVE, group: 'click', length_s: 1.9, loop: false, origin: 'game', stance: STAND,
      uses: [
        { type: 'event', key: 'click.single', group: 'click', via: 'motion_library', active: false, reason: 'click.single 只从 events 池抽（playClickReaction）' },
        { type: 'action', key: 'wave', name: '挥手', section: 'react', active: false, reason: '手动动作面板' },
      ],
      chains: [WAVE],
    },
    {
      name: FIDGET, group: 'idle', length_s: 2.6, loop: false, origin: 'game', stance: STAND,
      uses: [{ type: 'tier', key: 'idle.t1', group: 'idle', via: 'idle_tiers', weight: 1, stance: 'stand', active: true }], chains: [FIDGET],
    },
    // Sitting down by the window ends on a standing clip with no stand-up between: the gap the editor asks to fill.
    {
      name: SIT, group: 'base', length_s: 3, loop: true, origin: 'game', stance: SEATED,
      uses: [{ type: 'base', key: 'sit', group: 'base', active: true }], chains: [SIT_DOWN],
    },
    {
      name: SIT_DOWN, group: 'seat', length_s: 1.6, loop: false, next: SIT, origin: 'game', stance: { start: 'stand', end: 'sit' },
      uses: [{ type: 'event', key: 'seat', group: 'seat', via: 'events', weight: 1, active: true }], chains: [SIT_DOWN],
    },
    {
      name: HEART, group: 'seat', length_s: 3.2, loop: false, origin: 'imported', stance: STAND,
      uses: [{ type: 'chain', key: SIT_DOWN, group: 'seat', active: true }], chains: [SIT_DOWN],
    },
    { name: STAND_UP, group: 'seat', length_s: 1.1, loop: false, origin: 'game', stance: { start: 'sit', end: 'stand' }, uses: [], chains: [] },
    { name: SPIN, group: 'idle', length_s: 2.6, loop: false, origin: 'generated', stance: STAND, uses: [], chains: [] },
    // An MMD dance: played on the dance page only, never part of the motion editor.
    {
      name: DANCE, group: 'idle', length_s: 12, loop: false, origin: 'imported', stance: STAND,
      uses: [{ type: 'action', key: 'mmd_dance_a', group: 'idle', via: 'actions', weight: 1, active: true }], chains: [],
    },
  ],
  edges: [
    edge(THINK, IDLE, 'next', 1.8),
    edge(IDLE, THINK, 'start', 2),
    edge(IDLE, TO_RELAX, 'base', 0.5),
    edge(TO_RELAX, RELAX, 'bridge', 6.4),
    edge(IDLE, PONDER, 'start', 12, 0.4),
    edge(PONDER, PONDER_LOOP, 'next', 3.1),
    edge(PONDER_LOOP, PONDER_END, 'next', 0.4),
    edge(PONDER_END, IDLE, 'end', 30, 0.81),
    edge(PONDER_END, TO_RELAX, 'end', 45),
    edge(IDLE, PAT, 'start', null),
    edge(PAT, IDLE, 'end', 5),
    edge(IDLE, WAVE, 'start', 9, 0.26),
    edge(WAVE, IDLE, 'end', 7),
    edge(IDLE, FIDGET, 'start', 3),
    // Back to the stance too far to blend: a hard cut.
    edge(FIDGET, IDLE, 'end', 46),
    edge(IDLE, SIT_DOWN, 'start', 5),
    edge(SIT_DOWN, SIT, 'next', 2),
    edge(SIT, HEART, 'next', null),
    edge(HEART, IDLE, 'end', 6),
  ],
  chains: {
    [THINK]: [{ clip: THINK, length_s: 1.2, loop: false }, { clip: IDLE, length_s: 4, loop: true, note: '站姿循环，一直播', blend_in_s: 0.25 }],
    [TO_RELAX]: [{ clip: TO_RELAX, length_s: 0.8, loop: false }, { clip: RELAX, length_s: 3, loop: true, note: '站姿循环，一直播', blend_in_s: 0.25 }],
    [PONDER]: [
      { clip: PONDER, length_s: 1.5, loop: false },
      { clip: PONDER_LOOP, length_s: 2, loop: true, hold_range_s: [2, 2], note: '循环 2 s', blend_in_s: 0.25 },
      { clip: PONDER_END, length_s: 1.1, loop: false, blend_in_s: 0.25 },
    ],
    [PAT]: [{ clip: PAT, length_s: 2.2, loop: false }],
    [WAVE]: [{ clip: WAVE, length_s: 1.9, loop: false }],
    [FIDGET]: [{ clip: FIDGET, length_s: 2.6, loop: false }],
    [SIT_DOWN]: [
      { clip: SIT_DOWN, length_s: 1.6, loop: false },
      { clip: SIT, length_s: 3, loop: true, hold_range_s: [3, 5], note: '坐姿循环 3–5 秒', blend_in_s: 0.25 },
      { clip: HEART, length_s: 3.2, loop: false, blend_in_s: 0.3 },
    ],
  },
  counts: { clips: 16, edges: 19, chains: 7 },
};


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
    { name: STRETCH, group: 'daily', length_s: 1.2, loop: false, origin: 'game', stance: STAND, uses: [{ ...T1, weight: 3 }, named('伸懒腰')], chains: [STRETCH] },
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
    edge(RELAX_B, B_SPIN, 'start', 7),
    edge(B_SPIN, RELAX_B, 'end', 46),
    edge(RELAX_B, B_SIT_DOWN, 'start', 5),
    edge(B_SIT_DOWN, SIT_B, 'next', 2),
    edge(SIT_B, B_HEART, 'start', null, 0.3),
    edge(B_HEART, RELAX_B, 'end', 6),
    ...['look_left', 'click_once', 'greet_back'].flatMap((c) => [edge(RELAX_B, c, 'start', 4), edge(c, RELAX_B, 'end', 4)]),
  ],
  chains: {
    [STRETCH]: [
      { clip: STRETCH, length_s: 1.2, loop: false, blend_in_s: 0.25 },
      { clip: STRETCH_LOOP, length_s: 1.6, loop: true, hold_range_s: [3, 5], blend_in_s: 0.2 },
      { clip: STRETCH_END, length_s: 1.4, loop: false, blend_in_s: 0.2 },
    ],
    [B_SPIN]: [{ clip: B_SPIN, length_s: 2.6, loop: false }],
    [B_HEART]: [{ clip: B_HEART, length_s: 3.2, loop: false, blend_in_s: 0.3 }],
    [B_SIT_DOWN]: [{ clip: B_SIT_DOWN, length_s: 1.6, loop: false }, { clip: SIT_B, length_s: 3, loop: true, blend_in_s: 0.25 }],
    look_left: [{ clip: 'look_left', length_s: 1, loop: false }],
    click_once: [{ clip: 'click_once', length_s: 1.2, loop: false }],
    greet_back: [{ clip: 'greet_back', length_s: 1.5, loop: false }],
  },
};

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/characters/:character_id/motion-graph',
    handler: ({ params }) => {
      if (!CHARACTERS.some((c) => c.id === params.character_id)) return { status: 404, body: { error: 'unknown_character' } };
      if (params.character_id !== MOTION_GRAPH.character) return { status: 404, body: { error: 'motion_graph_missing' } };
      return { status: 200, body: hashParam('board') === '1' ? BOARD_GRAPH : MOTION_GRAPH };
    },
  },
];
