// The fake bridge's `GET /characters/:character_id/motion-groups`: three pools of the mock graph's `si` with proposals and refusals.
import { CHARACTERS } from '../../mock/fixtures';
import type { MockRoute } from '../../mock/types';
import type { MotionGroups } from '../motionGroups';

const POOLS: MotionGroups['pools'] = {
  'idle.t1': {
    posture: 'stand',
    pack: [{ clip: 'fidget_a', weight: 1 }],
    proposal: [
      { clip: 'relax_sp', weight: 1, why: 'token:ui_relax' },
      { clip: 'idle_b', weight: 1, why: 'structure:idle_loop' },
      { clip: 'stretch_a', weight: 1, why: 'structure:chain' },
    ],
    rejected: [{ clip: 'sit_loop', reason: 'stance_mismatch' }],
  },
  'session.thinking': {
    posture: 'stand',
    pack: [
      { clip: 'think_a', weight: 1 },
      { clip: 'ponder_start', weight: 2 },
    ],
    proposal: [{ clip: 'think_b', weight: 1, why: 'token:dialog_single' }],
    rejected: [{ clip: 'ponder_fall', reason: 'no_return' }],
  },
  // An event pool the pack has no member for; no clip of the mock graph uses it.
  'click.cheek': {
    posture: 'stand',
    pack: [],
    proposal: [
      { clip: 'pat_a', weight: 1, why: 'meaning:touch_face' },
      { clip: 'wave_a', weight: 1, why: 'meaning:touch_face' },
    ],
    rejected: [],
  },
};

const EXCLUDED: MotionGroups['excluded'] = [
  { clip: 'skill_a', reason: 'battle' },
  { clip: 'attack_b', reason: 'battle' },
  { clip: 'intro_a', reason: 'cutscene' },
  { clip: 'walk_loop', reason: 'locomotion' },
];

const UNCLASSIFIED = ['hold_a', 'tray_a'];

const pools = Object.values(POOLS);
export const MOTION_GROUPS: MotionGroups = {
  character: 'si',
  pools: POOLS,
  excluded: EXCLUDED,
  unclassified: UNCLASSIFIED,
  counts: {
    clips: pools.reduce((n, p) => n + p.pack.length + p.proposal.length + p.rejected.length, 0) + EXCLUDED.length + UNCLASSIFIED.length,
    pooled: pools.reduce((n, p) => n + p.pack.length, 0),
    proposed: pools.reduce((n, p) => n + p.proposal.length, 0),
    rejected: pools.reduce((n, p) => n + p.rejected.length, 0),
    excluded: EXCLUDED.length,
    unclassified: UNCLASSIFIED.length,
    proposals: pools.reduce((n, p) => n + p.proposal.length, 0),
  },
};

/** A character without the fixture has no motion graph. */
export const motionGroupRoutes: MockRoute[] = [
  {
    method: 'GET',
    path: '/characters/:character_id/motion-groups',
    handler: ({ params }) => {
      const id = params.character_id;
      if (!CHARACTERS.some((c) => c.id === id)) return { status: 404, body: { error: 'unknown_character' } };
      if (id !== MOTION_GROUPS.character) return { status: 404, body: { error: 'motion_graph_missing' } };
      return { status: 200, body: MOTION_GROUPS };
    },
  },
];
