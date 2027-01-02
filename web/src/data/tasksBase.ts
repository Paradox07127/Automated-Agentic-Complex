import { useQuery } from '@tanstack/react-query';
import type { AgentdResponse } from '../bridge';
import { AgentdCallError, get, request } from '../bridge/agentd';
import type { SessionsResponse, WorkResponse } from '../bridge/agentd-routes.generated';
import { appNow } from '../bridge/clock';
import {
  fromApproval,
  fromInteraction,
  fromSession,
  fromWork,
  type Approval,
  type Question,
  type Session,
  type Task,
  type WireApproval,
  type WireInteraction,
} from '../domain';
import { usePlugins } from '../shell/plugins';

/** What the task page lists, as domain objects. */
export interface TasksBase {
  /** As `/work` orders them: the open ones first, then the last ended first. */
  tasks: Task[];
  sessions: Session[];
  approvals: Approval[];
  questions: Question[];
}

/** A reply's failure; null when it answered or the endpoint is missing (404). */
const loadFail = ({ status, error, body }: AgentdResponse<unknown>): AgentdCallError | null =>
  status === 200 || (status === 404 && error?.code !== 'offline') ? null : new AgentdCallError(status, error?.code ?? `http_${status}`, error?.detail, body, error?.code ?? `HTTP ${status}`);

/** The failure that says most: that agentd is away, else the first. */
const worst = (fails: Array<AgentdCallError | null>) => fails.find((f) => f?.code === 'offline') ?? fails.find((f) => f !== null);

/** 待处理 as read: approvals and questions. */
export interface PendingBase {
  approvals: Approval[];
  questions: Question[];
  /** One of the two reads failed; its part is empty, the other's is kept. */
  failed?: AgentdCallError;
}

/** One pending read, mapped when it answers: an approval's seconds left count from then. */
async function part<T, R>(path: string, map: (body: T, now: number) => R[]): Promise<{ res: AgentdResponse<T>; rows: R[] }> {
  const res = await request<T>('GET', path);
  return { res, rows: res.status === 200 && res.body ? map(res.body, appNow()) : [] };
}

/** Which pending endpoints to read: `/approvals` needs AI 对话 / 派发任务与定时任务 / 智能体会话 / 外部智能体接入, `/agent/interactions` needs AI 对话. */
export interface PendingReads {
  approvals: boolean;
  interactions: boolean;
}

/** `/approvals` and `/agent/interactions` only, gated by owning plug-ins, so the time-critical items never wait for the task list. */
export async function loadPending(on: PendingReads): Promise<PendingBase> {
  const [approvals, questions] = await Promise.all([
    on.approvals ? part<{ approvals: WireApproval[] }, Approval>('/approvals', (b, now) => b.approvals.map((a) => fromApproval(a, now))) : null,
    on.interactions ? part<{ requests: WireInteraction[] }, Question>('/agent/interactions', (b) => b.requests.map(fromInteraction)) : null,
  ]);
  const fails = [approvals, questions].flatMap((p) => (p ? [loadFail(p.res)] : []));
  const failed = worst(fails);
  if (failed && (failed.code === 'offline' || fails.every(Boolean))) throw failed;
  return { approvals: approvals?.rows ?? [], questions: questions?.rows ?? [], ...(failed ? { failed } : {}) };
}

/** The one cache entry for the pending approvals and questions; the task page and the shell read it. */
export const PENDING_KEY = ['tasks-pending'] as const;

export function usePending() {
  const plugins = usePlugins();
  const on: PendingReads = {
    approvals: plugins.light_ai || plugins.personal_agent || plugins.coding_sessions || plugins.external_access,
    interactions: plugins.light_ai,
  };
  return useQuery({
    queryKey: [...PENDING_KEY, on.approvals, on.interactions],
    queryFn: () => loadPending(on),
    enabled: on.approvals || on.interactions,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnMount: 'always', // no event reaches a page that is closed
  });
}

export interface TasksList extends Pick<TasksBase, 'tasks' | 'sessions'> {
  /** The cursor of the `/work` page not read yet. */
  next: string | null;
}

/** The plug-ins the task list reads for: `/work` with either, `/sessions` with `sessions` 智能体会话; without `agent` 派发任务与定时任务 the work is the sessions the user began. */
export interface ListReads {
  sessions: boolean;
  agent: boolean;
}

const readWork = async (cursor?: string) => {
  const page = await get<WorkResponse>(`/work?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  return { tasks: page.work.map(fromWork), next: page.next_cursor };
};

/** Every cached read of the task list. */
export const TASKS_KEY = ['tasks-page'] as const;

/** The task list's first page, which holds the open work: the task page and ⌘K share its entry. */
export const tasksPage = (on: ListReads) => ({
  queryKey: [...TASKS_KEY, on.sessions, on.agent],
  queryFn: async (): Promise<TasksList> => {
    const [page, sessions] = await Promise.all([
      on.agent || on.sessions ? readWork() : { tasks: [], next: null },
      on.sessions ? get<SessionsResponse>('/sessions').then((r) => r.sessions.map(fromSession)) : [],
    ]);
    return { ...page, sessions };
  },
});

/** The work on every page from `cursor` on. */
export async function readRestOfWork(cursor: string | null): Promise<Task[]> {
  const rest: Task[] = [];
  while (cursor) {
    const page = await readWork(cursor);
    rest.push(...page.tasks);
    cursor = page.next;
  }
  return rest;
}
