// Overview reads in agentd's shapes. `demo=` and `state=error` in the page URL pick a demo.
import { isoWithOffset } from '../domain/units';
import { atS, MINUTE, NOW, WIRE_APPROVALS, WIRE_DELIVERIES, WIRE_INTERACTIONS, WIRE_LEDGER, WIRE_OBSERVATION, WIRE_TASK_ROWS } from './fixtures';
import { CHARACTER } from './fixtures/ids';
import { openTimed } from './timed';
import type { MockRoute } from './types';
import { bad, never, ok } from './respond';
import { hashQuery } from '../ui/pageQuery';

/** `GET /agent/snapshot`: every part is that route's body. */
const SNAPSHOT = {
  interactions: { requests: WIRE_INTERACTIONS },
  tasks: { tasks: WIRE_LEDGER },
  personal_tasks: { tasks: WIRE_TASK_ROWS, next_cursor: null },
  deliveries: { deliveries: WIRE_DELIVERIES, next_cursor: null },
  approvals: { approvals: WIRE_APPROVALS },
};

/** `GET /state`; `demo=quiet` sets a quiet window. */
function state(demo: string | null) {
  return {
    epoch: Math.floor(atS(8, 0)),
    character: CHARACTER,
    not_loaded: null,
    damaged: [],
    turn_generation: 42,
    reply_language: 'zh-Hans',
    listen_language: 'zh-Hans',
    observation: {
      ...WIRE_OBSERVATION,
      quiet: demo === 'quiet',
      quiet_until: demo === 'quiet' ? isoWithOffset(NOW + 58 * MINUTE) : null,
    },
    avatar: { visible: true, reason: null, since: isoWithOffset(NOW - 90 * MINUTE) },
  };
}

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/agent/snapshot',
    handler: () => {
      const q = hashQuery();
      if (q.get('state') === 'loading') return never();
      if (q.get('state') === 'error' || q.get('demo') === 'fail') return bad('internal_error', 500);
      if (q.get('state') === 'empty') return ok({ ...SNAPSHOT, interactions: null, tasks: null, personal_tasks: null, deliveries: null, approvals: null, timed: null });
      return ok(q.get('demo') === 'sparse' ? { ...SNAPSHOT, timed: { timed: openTimed() }, interactions: null, tasks: null, personal_tasks: null, deliveries: null, approvals: null } : { ...SNAPSHOT, timed: { timed: openTimed() } });
    },
  },
  { method: 'GET', path: '/state', handler: () => ok(state(hashQuery().get('demo'))) },
];
