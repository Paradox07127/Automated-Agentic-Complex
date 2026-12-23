// Pure state for the task page: local decisions applied on top of what agentd returned.
import {
  effectiveState,
  isReviewableDelivery,
  sortPending,
  type ActiveRun,
  type Approval,
  fromCodingReview,
  fromDeliveryReview,
  isCodingReview,
  type Delivery,
  type EffectiveState,
  type Goal,
  type PendingItem,
  type Plan,
  type Question,
  type Session,
  type Task,
} from '../../domain';
import { type RunTools, toolOf } from '../../data/runTools';
import type { TasksBase } from '../../data/tasksBase';

export interface TasksLocal {
  /** Approvals and questions already decided here. */
  resolved: Record<string, true>;
  /** Delivery decisions taken here. */
  decided: Record<string, { state: 'accepted' | 'rejected'; at: number }>;
  /** Stop time per task; it holds while the snapshot still shows `mark`, what the stop ended. */
  stopped: Record<string, { at: number; mark: string }>;
}

export const emptyLocal = (): TasksLocal => ({ resolved: {}, decided: {}, stopped: {} });

export interface TasksView {
  tasks: Task[];
  deliveries: Delivery[];
  /** Unresolved pending items in `sortPending` order. */
  pending: PendingItem[];
  activeRuns: Record<string, ActiveRun>;
  sessions: Session[];
  effective: Record<string, EffectiveState>;
  /** Stop time of each task whose local stop still holds. */
  stopped: Record<string, number>;
  goals: Goal[];
}

/** What a stop ends: the own session's turn as it stands, else the live run, else the row as it stands. */
export function stopMark(t: Pick<Task, 'id' | 'status' | 'updated_at'>, base: Pick<TasksBase, 'sessions' | 'activeRuns'>): string {
  const s = base.sessions.find((x) => x.own && x.task_id === t.id);
  if (s) return `session:${s.id}:${s.state}:${s.since}`;
  const run = base.activeRuns[t.id];
  return run ? `run:${run.run_id}:${run.generation}` : `task:${t.status}:${t.updated_at}`;
}

export function deriveView(base: TasksBase, local: TasksLocal): TasksView {
  // Once the snapshot shows the stopped run settled, or a newer one, the snapshot decides again.
  const stopped = Object.fromEntries(base.tasks.flatMap((t) => {
    const stop = local.stopped[t.id];
    return stop?.mark === stopMark(t, base) ? [[t.id, stop.at] as const] : [];
  }));
  const deliveries = base.deliveries.map((d) => {
    const dec = local.decided[d.id];
    return dec ? { ...d, state: dec.state, decided_at: d.decided_at ?? dec.at } : d;
  });
  const tasks = base.tasks.map((t): Task => {
    const at = stopped[t.id];
    if (at != null) return { ...t, status: 'cancelled', ended_at: at };
    const dec = t.delivery && local.decided[t.delivery.id];
    return dec ? { ...t, status: dec.state } : t;
  });
  const byId = new Map(tasks.map((t) => [t.id, t]));
  // An earlier version left undecided by a rerun is superseded: deciding it fails.
  const reviews = [
    ...deliveries.flatMap((d) => {
      const t = byId.get(d.task_id);
      return t?.delivery?.id === d.id && isReviewableDelivery(d, t) ? [fromDeliveryReview(d, t)] : [];
    }),
    ...tasks.filter(isCodingReview).map(fromCodingReview),
  ];
  // A foreground run asks with no job, so with no task id: it belongs to the task whose live run it is.
  const runTask = new Map(Object.entries(base.activeRuns).map(([id, r]) => [r.run_id, id]));
  const questions = base.questions.map((q) => (q.task_id == null ? { ...q, task_id: runTask.get(q.run_id) ?? null } : q));
  const pending = sortPending([...questions, ...base.approvals, ...reviews].filter((p) => !p.resolved && !local.resolved[p.id] && (p.task_id == null || stopped[p.task_id] == null)));
  const activeRuns = Object.fromEntries(Object.entries(base.activeRuns).filter(([id]) => stopped[id] == null));
  const sessions = base.sessions.filter((s) => s.task_id == null || stopped[s.task_id] == null);
  const effective = Object.fromEntries(tasks.map((t) => [t.id, effectiveState(t, { activeRuns, sessions, pending })]));
  return { tasks, deliveries, pending, activeRuns, sessions, effective, stopped, goals: base.goals };
}

const ENDED: ReadonlySet<EffectiveState | undefined> = new Set(['done', 'failed', 'stopped']);
export const isEnded = (view: TasksView, taskId: string) => ENDED.has(view.effective[taskId]);

/** A broker approval, or a role's exact-call approval (an interaction of kind approval). */
export type AskItem = Approval | (Question & { interaction_kind: 'approval' });
export const isAsk = (p: PendingItem): p is AskItem => p.kind === 'approval' || (p.kind === 'question' && p.interaction_kind === 'approval');

/** After an item leaves the list, select the one that took its place (or the new last one). */
export function nextAfter(ids: readonly string[], removed: string): string | null {
  const i = ids.indexOf(removed);
  const rest = ids.filter((id) => id !== removed);
  return rest[Math.min(Math.max(i, 0), rest.length - 1)] ?? null;
}

/** A task's open items: those naming it, and approvals of its own coding session (approvals carry no task id). */
export function pendingOf(view: Pick<TasksView, 'pending' | 'sessions'>, taskId: string): PendingItem[] {
  const sessions = new Set(view.sessions.filter((s) => s.task_id === taskId).map((s) => s.id));
  return view.pending.filter((p) => p.task_id === taskId || (p.kind === 'approval' && p.task_id == null && (sessions.has(p.session_id) || sessions.has(p.display_session ?? ''))));
}

/** A live plan from the feed. */
export type FeedPlan = Pick<Plan, 'revision' | 'steps'>;

/** The feed's plans and tools laid onto the snapshot: each task whose run has a plan gets its steps, each live run the tool it is calling. */
export function withFeed(base: TasksBase, plans: Readonly<Record<string, FeedPlan>>, tools: RunTools): TasksBase {
  return {
    ...base,
    tasks: base.tasks.map((t) => {
      const plan = t.run_id ? plans[t.run_id] : undefined;
      return plan ? { ...t, steps: plan.steps } : t;
    }),
    activeRuns: Object.fromEntries(
      Object.entries(base.activeRuns).map(([id, r]) => {
        const tool = toolOf(tools, r.run_id);
        return [id, tool ? { ...r, tool } : r];
      }),
    ),
  };
}
