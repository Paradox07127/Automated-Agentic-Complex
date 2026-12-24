// What comes later (api/sessions.py `_timed_*`, personal/timed.py): reminders and work in one list.
import type { Timed } from '../domain/timed';
import { atS, DAY, NOW } from './fixtures';
import type { MockResponse, MockRoute } from './types';
import { bad, ok } from './respond';
import { hashQuery } from '../ui/pageQuery';

const NOW_S = NOW / 1000;
const DAY_S = DAY / 1000;
const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];

const entry = (e: Partial<Timed> & Pick<Timed, 'id' | 'text' | 'created_at'>): Timed => ({
  does: 'tell', instruction: null, at: null, clock: null, days: null, event: null, state: 'on', snoozed: false, conversation_id: null, scope_id: null,
  last_run_at: null, last_job_id: null, last_error: null, seen_at: null, handled_at: null, revision: 1, updated_at: e.created_at, ...e,
});

/** Two went off this morning (the first one's card was shown), two come this afternoon, a daily 14:30 one snoozed to 14:45, one tomorrow morning; then her work. */
let timed: Timed[] = [
  entry({ id: 'c2b3c4d5e6f7', text: '站会', at: atS(10, 30), state: 'done', created_at: atS(9, 5), last_run_at: atS(10, 30), seen_at: atS(10, 30, 5), revision: 3 }),
  entry({ id: 'c3c4d5e6f7a8', text: '午餐', at: atS(12, 0), state: 'due', created_at: atS(9, 6), last_run_at: atS(12, 0), revision: 2 }),
  entry({ id: 'c4d5e6f7a8b9', text: '喝水', at: atS(14, 45), clock: '14:30', days: EVERY_DAY, snoozed: true, created_at: atS(8, 40), last_run_at: atS(14, 30), seen_at: atS(14, 30, 5), handled_at: atS(14, 30, 20), revision: 4 }),
  entry({ id: 'c0a1b2c3d4e5', text: '交报销单', at: atS(15, 0), created_at: atS(9, 12) }),
  entry({ id: 'c0f6a7b8c9d0', text: '周会', at: atS(16, 30), created_at: atS(10, 3) }),
  entry({ id: 'c1a2b3c4d5e6', text: '给房东打电话', at: atS(9, 0) + DAY_S, created_at: atS(11, 30) }),
  entry({ id: 'schedule-1', does: 'work', text: '日报', instruction: '总结仓库变化', at: atS(18, 30), clock: '18:30', days: [1, 2, 3, 4, 5], conversation_id: 'conversation-1', created_at: NOW_S - 5 * DAY_S, last_run_at: atS(18, 30) - DAY_S, last_job_id: 'job-1' }),
  entry({ id: 'schedule-2', does: 'work', text: '每周五整理周报', instruction: '汇总本周完成的任务与草稿', clock: '17:00', days: [5], state: 'off', created_at: NOW_S - 5 * DAY_S }),
];
let seq = 3;

/** Writes `change` into the entry; what agentd answers. */
function set(id: string | undefined, change: (e: Timed) => Partial<Timed>): MockResponse {
  const found = timed.find((e) => e.id === id);
  if (!found) return bad('unknown_timed', 404);
  const next = { ...found, ...change(found), revision: found.revision + 1, updated_at: NOW_S };
  timed = timed.map((e) => (e === found ? next : e));
  return ok({ entry: next });
}

export const routes: MockRoute[] = [
  { method: 'GET', path: '/timed', handler: () => (hashQuery().get('state') === 'error' ? bad('internal_error', 500) : ok({ timed })) },
  {
    method: 'POST',
    path: '/timed',
    handler: ({ body }) => {
      const b = body as Partial<Timed> & Pick<Timed, 'text'>;
      const item = entry({ ...b, at: b.clock ? atS(18, 30) : (b.at ?? null), id: `schedule-${seq++}`, created_at: NOW_S });
      timed = [...timed, item];
      return ok({ entry: item }, 201);
    },
  },
  { method: 'PUT', path: '/timed/:id', handler: ({ params, body }) => set(params.id, () => body as Partial<Timed>) },
  {
    method: 'DELETE',
    path: '/timed/:id',
    handler: ({ params }) => {
      if (!timed.some((e) => e.id === params.id)) return bad('unknown_timed', 404);
      timed = timed.filter((e) => e.id !== params.id);
      return ok({ deleted: true });
    },
  },
  { method: 'POST', path: '/timed/:id/snooze', handler: ({ params, body }) => set(params.id, () => ({ state: 'on', snoozed: true, at: NOW_S + (body as { minutes: number }).minutes * 60 })) },
  { method: 'POST', path: '/timed/:id/complete', handler: ({ params }) => set(params.id, (e) => ({ handled_at: NOW_S, ...(e.clock ? {} : { state: 'done' }) })) },
  {
    method: 'POST',
    path: '/timed/:id/run',
    handler: ({ params }) => {
      const job_id = `job-run-${seq++}`;
      const done = set(params.id, () => ({ last_run_at: NOW_S, last_job_id: job_id }));
      return done.status === 200 ? ok({ job_id }, 202) : done;
    },
  },
];

/** The part of `GET /agent/snapshot`. */
export const openTimed = () => timed.filter((e) => e.state === 'on' || e.state === 'due');
