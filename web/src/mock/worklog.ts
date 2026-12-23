// Work-memory endpoints (worklog_http.py) served from the C6 schemas' examples; PATCH changes this module's copy.
import memorySessionsSchema from '../../../protocol/C6-agentd-api/schemas/memory-sessions.json';
import memoryTaskSchema from '../../../protocol/C6-agentd-api/schemas/memory-task.json';
import memoryTasksSchema from '../../../protocol/C6-agentd-api/schemas/memory-tasks.json';
import { asAsked, paused } from './memory';
import { bad, ok } from './respond';
import type { MockRoute } from './types';

const memorySessions = memorySessionsSchema.examples[0]!;
const memoryTasks = memoryTasksSchema.examples[0]!;
const memoryTask = memoryTaskSchema.examples[0]!;

const workTasks = memoryTasks.tasks.map((task) => ({ ...task }));
const workStatuses = ['active', 'done', 'parked', 'uncertain'];
export const routes: MockRoute[] = [
  {
    method: 'GET', path: '/memory/sessions',
    handler: ({ query }) => {
      const day = query.get('day') ?? memorySessions.day;
      return ok({ day, sessions: paused() || day !== memorySessions.day ? [] : memorySessions.sessions });
    },
  },
  {
    method: 'GET', path: '/memory/tasks',
    handler: ({ query }) => asAsked({ tasks: [], counts: {} }, () => {
      const statuses = query.has('status') ? query.get('status')!.split(',') : workStatuses;
      const tasks = paused() ? [] : workTasks;
      return ok({ tasks: tasks.filter((task) => statuses.includes(task.status)),
        counts: Object.fromEntries(workStatuses.map((status) => [status, tasks.filter((task) => task.status === status).length])) });
    }),
  },
  {
    method: 'GET', path: '/memory/tasks/:task_id',
    handler: ({ params }) => {
      const task = paused() ? undefined : workTasks.find((task) => task.id === params.task_id);
      return task ? ok({ task, sessions: memoryTask.sessions.filter((session) => session.task_id === task.id) }) : bad('task_not_found', 404);
    },
  },
  {
    method: 'PATCH', path: '/memory/tasks/:task_id',
    handler: ({ params, body }) => {
      const task = paused() ? undefined : workTasks.find((task) => task.id === params.task_id);
      if (!task) return bad('task_not_found', 404);
      const { expected_revision, ...sent } = body as { expected_revision: number; status?: string; title?: string; goal?: string };
      if (task.revision !== expected_revision) return bad('revision_conflict', 409, { task });
      Object.assign(task, sent, { ...('goal' in sent ? { goal_authority: 'user_corrected' } : {}), edited: true, revision: task.revision + 1 });
      return ok({ ...task });
    },
  },
];
