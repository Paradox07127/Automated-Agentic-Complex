// Pure state for the task page: local decisions applied on top of what agentd returned.
import { isEnded, sortPending, versionOf, type PendingItem, type Plan, type Session, type Task } from '../../domain';
import { type RunTools, toolOf } from '../../data/runTools';
import type { TasksBase } from '../../data/tasksBase';

export interface TasksLocal {
  /** Approvals and questions already decided here, by `versionOf`. */
  resolved: Record<string, true>;
  /** Stop time per task; it holds while the snapshot still shows `mark`, what the stop ended. */
  stopped: Record<string, { at: number; mark: string }>;
}

export const emptyLocal = (): TasksLocal => ({ resolved: {}, stopped: {} });

export interface TasksView {
  tasks: Task[];
  /** Unresolved pending items in `sortPending` order. */
  pending: PendingItem[];
  sessions: Session[];
}

/** What a stop ends: the run as it stands, and an own session's last progress. */
export const stopMark = (t: Task, sessions: readonly Session[]): string =>
  [t.state, t.run_id, t.started_at, sessions.find((s) => s.id === t.session_id)?.since].join();

/** Whether an open item is the task's: it names it, or its run or its coding session asks it. */
const holds = (t: Task, p: PendingItem) =>
  p.task_id === t.id ||
  (p.kind === 'question' ? p.run_id === t.run_id : p.work ? p.work.run_id === t.run_id : t.session_id !== null && [p.session_id, p.display_session].includes(t.session_id));

export function deriveView(base: TasksBase, local: TasksLocal): TasksView {
  // Once the snapshot shows the stopped run settled, or a newer one, the snapshot decides again.
  const stopped: Task[] = [];
  const tasks = base.tasks.map((t): Task => {
    const stop = local.stopped[t.id];
    if (!stop || stop.mark !== stopMark(t, base.sessions)) return t;
    stopped.push(t);
    return { ...t, state: 'stopped', ended_at: stop.at };
  });
  const pending = sortPending([...base.questions, ...base.approvals].filter((p) => !p.resolved && !local.resolved[versionOf(p)] && !stopped.some((t) => holds(t, p))));
  return { tasks, pending, sessions: base.sessions };
}

/** After an item leaves the list, select the one that took its place (or the new last one). */
export function nextAfter(ids: readonly string[], removed: string): string | null {
  const i = ids.indexOf(removed);
  const rest = ids.filter((id) => id !== removed);
  return rest[Math.min(Math.max(i, 0), rest.length - 1)] ?? null;
}

/** A task's open items. */
export const pendingOf = (view: Pick<TasksView, 'pending'>, task: Task): PendingItem[] => view.pending.filter((p) => holds(task, p));

/** A live plan from the feed. */
export type FeedPlan = Pick<Plan, 'revision' | 'steps'>;

/** The feed's plans and tools laid onto the open tasks: each whose run has a plan gets its steps, and the tool the run is calling. */
export function withFeed(base: TasksBase, plans: Readonly<Record<string, FeedPlan>>, tools: RunTools): TasksBase {
  return {
    ...base,
    tasks: base.tasks.map((t) => {
      if (t.run_id === null || isEnded(t)) return t;
      const plan = plans[t.run_id];
      const tool = toolOf(tools, t.run_id);
      return plan || tool ? { ...t, ...(plan && { steps: plan.steps }), ...(tool && { tool }) } : t;
    }),
  };
}
