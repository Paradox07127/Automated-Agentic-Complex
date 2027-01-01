// GET /characters/:character_id/motion-graph (C6): a small `endfield-motion-graph/v1` for `si`; `voice_a` has a pack without one.
import type { ChainEdit } from '../bridge/protocol';
import { CHARACTERS } from './fixtures';
import type { MockRoute } from './types';

const STAND = { start: 'stand', end: 'stand' };
const SEATED = { start: 'sit', end: 'sit' };
const edge = (from: string, to: string, kind: string, gap: number | null, blend_s = 0.25) => ({ from, to, kind, gap, blend_s });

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

const NOTES: Record<string, string> = { [THINK]: '侧过头，手托下巴想一会儿。', [WAVE]: '右手抬到肩侧，小幅挥动。', [PAT]: '闭眼低头，让你摸。' };

export const MOTION_GRAPH = {
  schema: 'endfield-motion-graph/v1',
  character: 'si',
  package_key: 'si@1.0.0#0',
  chain_links: {},
  crossfade_s: 0.25,
  clips: [
    { name: IDLE, group: 'base', title: IDLE, fixed: true, length_s: 4, loop: true, origin: 'game', stance: STAND },
    { name: THINK, group: 'session.thinking', title: THINK, fixed: false, length_s: 1.2, loop: false, next: IDLE, origin: 'game', stance: STAND },
    { name: RELAX, group: 'base', title: RELAX, fixed: true, length_s: 3, loop: true, origin: 'game', stance: STAND },
    { name: TO_RELAX, group: 'base', title: TO_RELAX, fixed: true, length_s: 0.8, loop: false, next: RELAX, origin: 'game', stance: STAND },
    { name: PONDER, group: 'session.thinking', title: PONDER, fixed: false, length_s: 1.5, loop: false, next: PONDER_LOOP, origin: 'game', stance: STAND },
    { name: PONDER_LOOP, group: 'session.thinking', title: PONDER_LOOP, fixed: false, length_s: 2, loop: true, next: PONDER_END, origin: 'game', stance: STAND },
    { name: PONDER_END, group: 'session.thinking', title: PONDER_END, fixed: false, length_s: 1.1, loop: false, origin: 'game', stance: STAND },
    { name: PAT, group: 'click', title: PAT, fixed: false, length_s: 2.2, loop: false, origin: 'imported', stance: STAND },
    { name: WAVE, group: 'click', title: '挥手', fixed: false, length_s: 1.9, loop: false, origin: 'game', stance: STAND },
    { name: FIDGET, group: 'idle', title: FIDGET, fixed: false, length_s: 2.6, loop: false, origin: 'game', stance: STAND },
    // Sitting down by the window ends on a standing clip with no stand-up between: the gap the editor asks to fill.
    { name: SIT, group: 'base', title: SIT, fixed: true, length_s: 3, loop: true, origin: 'game', stance: SEATED },
    { name: SIT_DOWN, group: 'seat', title: SIT_DOWN, fixed: false, length_s: 1.6, loop: false, next: SIT, origin: 'game', stance: { start: 'stand', end: 'sit' } },
    { name: HEART, group: 'seat', title: HEART, fixed: false, length_s: 3.2, loop: false, origin: 'imported', stance: STAND },
    { name: STAND_UP, group: 'seat', title: STAND_UP, fixed: false, length_s: 1.1, loop: false, origin: 'game', stance: { start: 'sit', end: 'stand' } },
    { name: SPIN, group: 'idle', title: SPIN, fixed: false, length_s: 2.6, loop: false, origin: 'generated', stance: STAND },
  ].map((c) => ({ note: NOTES[c.name] ?? '', tags: c.name === THINK ? ['托腮'] : [], prop: c.name === PONDER, ...c })),
  pools: [
    { kind: 'event', key: 'session.thinking', group: 'session.thinking', scene: 'work', posture: 'stand', refusals: 'stand', clips: [{ clip: THINK, weight: 1 }, { clip: PONDER, weight: 2 }] },
    { kind: 'event', key: 'click.head', group: 'click', scene: 'you', posture: 'stand', refusals: 'stand', clips: [{ clip: PAT, weight: 1 }] },
    { kind: 'event', key: 'click.cheek', group: 'click', scene: 'you', posture: 'stand', refusals: 'stand', clips: [] },
    { kind: 'tier', key: 'idle.t1', group: 'idle', scene: 'idle', posture: 'stand', refusals: 'stand', clips: [{ clip: FIDGET, weight: 1 }] },
    { kind: 'activity', key: 'think', group: 'session.thinking', scene: 'work', posture: 'stand', clips: [{ clip: PONDER, weight: 1 }] },
    { kind: 'activity', key: 'seat', group: 'seat', scene: null, posture: 'stand', clips: [{ clip: SIT_DOWN, weight: 1 }] },
    { kind: 'intent', key: 'intent.greet', group: 'speech', scene: 'talk', posture: 'stand', refusals: 'stand', clips: [{ clip: WAVE, weight: 1 }] },
    { kind: 'speech', key: 'talk.happy', group: 'speech', scene: 'talk', posture: 'stand', refusals: 'stand', clips: [{ clip: WAVE, weight: 1 }] },
    { kind: 'speech', key: 'talk.explain', group: 'speech', scene: 'talk', posture: 'stand', refusals: 'stand', clips: [{ clip: PAT, weight: 1 }] },
  ],
  refusals: { stand: { [SIT_DOWN]: 'no_return' } } as Record<string, Record<string, string>>,
  bases: [
    { clip: IDLE, family: 'dialog', hub: true },
    { clip: RELAX, family: 'relax', hub: false },
    { clip: SIT, family: 'sit', hub: false },
  ],
  bridges: { [TO_RELAX]: RELAX },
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

/** What an import of a generated motion leaves in the graph: a clip that starts its own chain. */
export function addGenerated(clip: string, title: string) {
  MOTION_GRAPH.clips.push({ name: clip, group: 'unwired', title, fixed: false, length_s: 3, loop: false, origin: 'generated', stance: STAND, note: '', tags: [], prop: false });
  Object.assign(MOTION_GRAPH.chains, { [clip]: [{ clip, length_s: 3, loop: false }] });
  MOTION_GRAPH.edges.push(edge(IDLE, clip, 'start', 4), edge(clip, IDLE, 'end', 6));
}

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/characters/:character_id/motion-graph',
    handler: ({ params }) => {
      if (!CHARACTERS.some((c) => c.id === params.character_id)) return { status: 404, body: { error: 'unknown_character' } };
      if (params.character_id !== MOTION_GRAPH.character) return { status: 404, body: { error: 'motion_graph_missing' } };
      // A copy: the fake chain edits change the graph in place.
      return { status: 200, body: structuredClone(MOTION_GRAPH) };
    },
  },
  {
    method: 'POST',
    path: '/characters/:character_id/motion-graph/fits',
    handler: ({ body }) => {
      const { package_key, edits } = body as { package_key: string; edits: ChainEdit[] };
      if (package_key !== MOTION_GRAPH.package_key) return { status: 409, body: { error: 'stale' } };
      // agentd draws every chain anew; the mock takes what does not loop.
      return { status: 200, body: { taken: edits.map((e) => !MOTION_GRAPH.clips.find((c) => c.name === e.clip)?.loop) } };
    },
  },
];
