// Local schedules (api/sessions.py `_schedules_*`, personal/schedules.py): GET/POST /schedules, PUT/DELETE /schedules/:id, POST /schedules/:id/run.
import schedulesSchema from '../../../protocol/C6-agentd-api/schemas/schedules.json';
import type { ScheduleTrigger, WireSchedule } from '../domain/schedules';
import { NOW } from './fixtures';
import type { MockRoute } from './types';
import { bad, ok } from './respond';

const NOW_S = NOW / 1000;
const schedulesFixture = schedulesSchema.examples[0]!;
/** C6's `GET /schedules` first reply; the schema example's other items are type samples, not demo rows. The JSON import widens trigger.kind to string. */
const FIXTURE = schedulesFixture.schedules[0] as WireSchedule;
const { next_run_at: NEXT_S, created_at: BASE_S } = schedulesFixture.schedules[0]!;

const INITIAL_SCHEDULES: readonly WireSchedule[] = [
  FIXTURE,
  {
    schedule_id: 'schedule-2',
    title: '每周五整理周报',
    instruction: '汇总本周完成的任务与草稿',
    trigger: { kind: 'weekly', weekday: 5, at: '17:00' },
    enabled: false,
    created_from: 'agent_proposal',
    conversation_id: null,
    scope_id: null,
    next_run_at: null,
    last_run_at: null,
    last_job_id: null,
    last_error: null,
    created_at: BASE_S,
    updated_at: BASE_S,
    accepted_at: null,
  },
];

let schedules: WireSchedule[] = [];
let seq = 0;

export function resetSchedules(): void {
  schedules = INITIAL_SCHEDULES.map((s) => ({ ...s, trigger: { ...s.trigger } }));
  seq = 3;
}
resetSchedules();

const nextRunAt = (trigger: ScheduleTrigger, enabled: boolean) => (!enabled || trigger.kind === 'session_done' ? null : NEXT_S);
const find = (id: string | undefined) => schedules.find((s) => s.schedule_id === id);
const put = (next: WireSchedule) => void (schedules = schedules.map((s) => (s.schedule_id === next.schedule_id ? next : s)));

export const routes: MockRoute[] = [
  {
    method: 'GET',
    path: '/schedules',
    handler: ({ query }) => {
      if (query.get('fail') === '1') return bad('internal_error', 500);
      return ok({ schedules });
    },
  },
  {
    method: 'POST',
    path: '/schedules',
    handler: ({ body }) => {
      const b = body as Pick<WireSchedule, 'title' | 'instruction' | 'trigger'> & Partial<WireSchedule>;
      const enabled = b.enabled ?? false;
      const item: WireSchedule = {
        conversation_id: null,
        scope_id: null,
        ...b,
        schedule_id: `schedule-${seq++}`,
        enabled,
        created_from: 'user',
        next_run_at: nextRunAt(b.trigger, enabled),
        last_run_at: null,
        last_job_id: null,
        last_error: null,
        created_at: NOW_S,
        updated_at: NOW_S,
        accepted_at: enabled ? NOW_S : null,
      };
      schedules = [...schedules, item];
      return ok({ schedule: item }, 201);
    },
  },
  {
    method: 'PUT',
    path: '/schedules/:id',
    handler: ({ params, body }) => {
      const current = find(params.id);
      if (!current) return bad('unknown_schedule', 404);
      const next = { ...current, ...(body as Partial<WireSchedule>), updated_at: NOW_S };
      const updated: WireSchedule = { ...next, next_run_at: nextRunAt(next.trigger, next.enabled), accepted_at: current.accepted_at ?? (next.enabled ? NOW_S : null) };
      put(updated);
      return ok({ schedule: updated });
    },
  },
  {
    method: 'DELETE',
    path: '/schedules/:id',
    handler: ({ params }) => {
      if (!find(params.id)) return bad('unknown_schedule', 404);
      schedules = schedules.filter((s) => s.schedule_id !== params.id);
      return ok({ deleted: true });
    },
  },
  {
    method: 'POST',
    path: '/schedules/:id/run',
    handler: ({ params }) => {
      const current = find(params.id);
      if (!current) return bad('unknown_schedule', 404);
      const jobId = `job-run-${seq++}`;
      put({ ...current, last_run_at: NOW_S, last_job_id: jobId, updated_at: NOW_S });
      return ok({ job_id: jobId }, 202);
    },
  },
];
