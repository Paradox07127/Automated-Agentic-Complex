// Overview reads in agentd's shapes. `demo=` and `state=error` in the page URL pick a demo.
import type { CommitmentsResponse } from '../bridge/agentd-routes.generated';
import { isoWithOffset } from '../domain/units';
import { atS, DAY, MINUTE, NOW, WIRE_APPROVALS, WIRE_DELIVERIES, WIRE_INTERACTIONS, WIRE_LEDGER, WIRE_OBSERVATION, WIRE_TASK_ROWS } from './fixtures';
import { CHARACTER } from './fixtures/ids';
import type { MockResponse, MockRoute } from './types';
import { bad, never, ok } from './respond';
import { hashQuery } from '../ui/pageQuery';

const NOW_S = NOW / 1000;

/** `commitments` rows (commitments.py COLUMNS): two went off this morning (the first one's card was shown), two armed this afternoon, one daily 14:30 snoozed to 14:45, one tomorrow morning. */
const WIRE_COMMITMENTS: CommitmentsResponse['commitments'] = [
  { id: 'c2b3c4d5e6f7', text: '站会', due_at: atS(10, 30), state: 'fulfilled', created_at: atS(9, 5), created_line: null, delivered_line: '站会时间到了。', updated_at: atS(10, 31), revision: 1, repeat: null, trigger: null, seen_at: atS(10, 30, 5), handled_at: null, series_at: null },
  { id: 'c3c4d5e6f7a8', text: '午餐', due_at: atS(12, 0), state: 'triggered', created_at: atS(9, 6), created_line: null, delivered_line: '该吃午饭了。', updated_at: atS(12, 0), revision: 1, repeat: null, trigger: null, seen_at: null, handled_at: null, series_at: null },
  { id: 'c0a1b2c3d4e5', text: '交报销单', due_at: atS(15, 0), state: 'armed', created_at: atS(9, 12), created_line: null, delivered_line: null, updated_at: atS(9, 12), revision: 1, repeat: null, trigger: null, seen_at: null, handled_at: null, series_at: null },
  { id: 'c0f6a7b8c9d0', text: '周会', due_at: atS(16, 30), state: 'armed', created_at: atS(10, 3), created_line: null, delivered_line: null, updated_at: atS(10, 3), revision: 1, repeat: null, trigger: null, seen_at: null, handled_at: null, series_at: null },
  { id: 'c4d5e6f7a8b9', text: '喝水', due_at: atS(14, 45), state: 'armed', created_at: atS(8, 40), created_line: null, delivered_line: '该喝水了。', updated_at: atS(14, 30, 20), revision: 2, repeat: 'daily', trigger: null, seen_at: atS(14, 30, 5), handled_at: atS(14, 30, 20), series_at: atS(14, 30) + DAY / 1000 },
  { id: 'c1a2b3c4d5e6', text: '给房东打电话', due_at: atS(9, 0) + DAY / 1000, state: 'armed', created_at: atS(11, 30), created_line: null, delivered_line: null, updated_at: atS(11, 30), revision: 1, repeat: null, trigger: null, seen_at: null, handled_at: null, series_at: null },
];

/** `GET /agent/snapshot`: every part is that route's body. */
const SNAPSHOT = {
  interactions: { requests: WIRE_INTERACTIONS },
  tasks: { tasks: WIRE_LEDGER },
  personal_tasks: { tasks: WIRE_TASK_ROWS, next_cursor: null },
  deliveries: { deliveries: WIRE_DELIVERIES, next_cursor: null },
  commitments: { commitments: WIRE_COMMITMENTS },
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

/** server.py `_commitment_action`: snooze takes {minutes}; replies {commitment}. */
function settle(id: string | undefined, action: 'snooze' | 'complete' | 'cancel', body: unknown): MockResponse {
  const row = WIRE_COMMITMENTS.find((c) => c.id === id);
  if (!row) return bad('unknown_commitment', 404);
  const next = action === 'snooze' ? { state: 'armed', due_at: NOW_S + (body as { minutes: number }).minutes * 60 } : { state: action === 'complete' ? 'fulfilled' : 'cancelled' };
  return ok({ commitment: { ...row, ...next, updated_at: NOW_S } });
}

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/agent/snapshot',
    handler: () => {
      const q = hashQuery();
      if (q.get('state') === 'loading') return never();
      if (q.get('state') === 'error' || q.get('demo') === 'fail') return bad('internal_error', 500);
      if (q.get('state') === 'empty') return ok({ ...SNAPSHOT, interactions: null, tasks: null, personal_tasks: null, deliveries: null, approvals: null, commitments: null });
      return ok(q.get('demo') === 'sparse' ? { ...SNAPSHOT, interactions: null, tasks: null, personal_tasks: null, deliveries: null, approvals: null } : SNAPSHOT);
    },
  },
  { method: 'GET', path: '/state', handler: () => ok(state(hashQuery().get('demo'))) },
  { method: 'GET', path: '/commitments', handler: () => ok({ commitments: WIRE_COMMITMENTS }) },
  { method: 'POST', path: '/commitments/:id/snooze', handler: ({ params, body }) => settle(params.id, 'snooze', body) },
  { method: 'POST', path: '/commitments/:id/complete', handler: ({ params, body }) => settle(params.id, 'complete', body) },
  { method: 'POST', path: '/commitments/:id/cancel', handler: ({ params, body }) => settle(params.id, 'cancel', body) },
];
