// The fake bridge's `GET /characters/:character_id/motion-groups`: three pools of the mock graph's `si`.
import { CHARACTERS } from '../../mock/fixtures';
import type { MockRoute } from '../../mock/types';
import type { MotionGroups } from '../motionGroups';

const POOLS: MotionGroups['pools'] = {
  'idle.t1': {
    posture: 'stand',
    pack: [{ clip: 'fidget_a', weight: 1 }],
  },
  'session.thinking': {
    posture: 'stand',
    pack: [
      { clip: 'think_a', weight: 1 },
      { clip: 'ponder_start', weight: 2 },
    ],
  },
  // An event pool the pack has no member for; no clip of the mock graph uses it.
  'click.cheek': {
    posture: 'stand',
    pack: [],
  },
};

const MOTION_GROUPS: MotionGroups = { character: 'si', pools: POOLS };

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
