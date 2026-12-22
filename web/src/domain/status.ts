import i18next from '../i18n';
import type { EffectiveState, RunState, SessionState, VisualShape, VisualStateKey, VisualTone } from './states';
import type { Delivery, Session, Task } from './work';

/** Failed/stopped/superseded deliveries are inspectable, but cannot be accepted by the backend. */
export function isReviewableDelivery(d: Delivery, task?: Pick<Task, 'status'>): boolean {
  return !d.redacted && d.decided_at == null && ['needs_review', 'succeeded'].includes(d.outcome ?? '')
    && (!task || ['needs_review', 'succeeded'].includes(task.status));
}

/** What `effectiveState` needs besides the task row. Every page passes the same three sources. */
export interface EffectiveContext {
  /** Live run per task id (presence / overview running rows). */
  activeRuns?: Readonly<Record<string, { state: RunState } | undefined>>;
  /** `/sessions` rows. */
  sessions?: ReadonlyArray<{ task_id: string | null; state: SessionState }>;
  /** Unresolved approvals, questions and reviews. */
  pending?: ReadonlyArray<{ task_id: string | null; resolved?: boolean }>;
}

const awaitingRun = (state: RunState | undefined) => state != null && (state.startsWith('awaiting') || state === 'waiting_user');
const awaitingSession = (state: SessionState | undefined) => state === 'awaiting_approval' || state === 'awaiting_input';

/**
 * Task group: proposed / waiting_user / needs_review, an awaiting run, an external session
 * awaiting approval or input, or any unresolved pending item (`open`) make the task "等你"; otherwise the status decides.
 */
function stateOf(task: Pick<Task, 'status'>, open: boolean, session: { state: SessionState } | undefined, run: RunState | undefined): EffectiveState {
  if (['failed', 'rejected', 'denied'].includes(task.status)) return 'failed';
  if (['interrupted', 'cancelled', 'expired'].includes(task.status)) return 'stopped';
  if (['succeeded', 'accepted'].includes(task.status) && !open) return 'done';
  if (task.status === 'needs_review' || task.status === 'proposed' || task.status === 'waiting_user' || awaitingRun(run) || awaitingSession(session?.state) || open) {
    return 'waiting';
  }
  if (session?.state === 'idle') return 'idle';
  if (session?.state === 'error') return 'failed';
  return 'running';
}

/** The task's group (stateOf) under the three sources. */
export function effectiveState(task: Pick<Task, 'id' | 'status'>, ctx: EffectiveContext = {}): EffectiveState {
  const open = !!ctx.pending?.some((p) => p.task_id === task.id && !p.resolved);
  return stateOf(task, open, ctx.sessions?.find((s) => s.task_id === task.id), ctx.activeRuns?.[task.id]?.state);
}

/** The single "等你" count: waiting tasks and unresolved items. Sidebar, overview, tasks and desktop all use it. */
export function countWaiting(
  tasks: ReadonlyArray<Pick<Task, 'id' | 'status'>>,
  ctx: EffectiveContext = {},
): { tasks: number; items: number } {
  const unresolved = (ctx.pending ?? []).filter((p) => !p.resolved);
  const open = new Set(unresolved.map((p) => p.task_id));
  // Reversed so a task's first session wins, as a find would.
  const sessions = new Map([...(ctx.sessions ?? [])].reverse().map((x) => [x.task_id, x]));
  return {
    tasks: tasks.filter((t) => stateOf(t, open.has(t.id), sessions.get(t.id), ctx.activeRuns?.[t.id]?.state) === 'waiting').length,
    items: unresolved.length,
  };
}

/** jobs.py cancel settles a job only from these. */
const JOB_STOP = ['queued', 'running', 'waiting_user', 'interrupted'];
/** `/tasks/{id}/cancel` of a character task accepts only these (routes/http.py). */
const CHARACTER_STOP = ['running', 'returned', 'verifying'];
/** An own session's turn is running (own.py LIVE_STATES, and a turn still starting). */
const TURN_LIVE = ['accepted', 'running', 'thinking', 'running_tool', 'awaiting_approval'];

/** Tasks a stop can apply to, by the route stopOne takes: a job agentd can cancel, an own session's live turn, else a live row. */
export function stoppable(t: Task, view: { sessions: Session[] }): boolean {
  if (t.source === 'ext') return false;
  if (t.job_id) return JOB_STOP.includes(t.status);
  if (t.target === 'character' && t.task_id) return CHARACTER_STOP.includes(t.status);
  const session = view.sessions.find((s) => s.own && s.task_id === t.id);
  if (session) return TURN_LIVE.includes(session.state);
  return ['running', 'queued', 'waiting_user', 'returned', 'verifying', 'needs_review'].includes(t.status);
}

interface StateVisual {
  tone: VisualTone;
  shape: VisualShape;
  /** Text channel, always shown or read out. */
  label: string;
  /** CSS custom property name for the colour channel. */
  token: string;
}

const TOKEN: Record<VisualTone, string> = {
  ok: '--ef-state-ok',
  failed: '--ef-state-failed',
  warning: '--ef-state-warning',
  waiting: '--ef-state-waiting',
  running: '--ef-state-running',
  idle: '--ef-state-idle',
  cancelled: '--ef-state-cancelled',
};

const SHAPE: Record<VisualTone, VisualShape> = {
  ok: 'check',
  failed: 'square',
  warning: 'triangle',
  waiting: 'diamond',
  running: 'ring',
  idle: 'dot',
  cancelled: 'hollow-square',
};

/** Each state's tone and the key of its label. */
const MAP = {
  queued: ['idle', 'domain:state.queued'],
  thinking: ['running', 'common:status.thinking'],
  running_tool: ['running', 'domain:state.runningTool'],
  verifying: ['running', 'domain:state.verifying'],
  running: ['running', 'common:status.inProgress'],
  in_progress: ['running', 'common:status.inProgress'],
  current: ['running', 'domain:state.current'],
  awaiting_input: ['waiting', 'common:status.awaitingAnswer'],
  waiting_user: ['waiting', 'common:status.awaitingAnswer'],
  proposed: ['waiting', 'common:status.awaitingApproval'],
  approved: ['idle', 'domain:state.approved'],
  returned: ['running', 'domain:state.returned'],
  denied: ['failed', 'domain:state.denied'],
  expired: ['cancelled', 'domain:state.expired'],
  awaiting_approval: ['waiting', 'common:status.awaitingApproval'],
  needs_review: ['waiting', 'domain:state.needsReview'],
  waiting: ['waiting', 'common:status.pending'],
  produced: ['waiting', 'domain:state.produced'],
  presented: ['waiting', 'domain:state.presented'],
  viewed: ['waiting', 'domain:state.viewed'],
  warning: ['warning', 'domain:state.warning'],
  blocked: ['warning', 'domain:state.blocked'],
  paused: ['cancelled', 'common:status.paused'],
  succeeded: ['ok', 'common:status.completed'],
  completed: ['ok', 'common:status.completed'],
  accepted: ['ok', 'domain:state.accepted'],
  ok: ['ok', 'domain:state.ok'],
  done: ['ok', 'common:status.completed'],
  failed: ['failed', 'common:status.failed'],
  error: ['failed', 'common:status.error'],
  broken: ['failed', 'domain:state.broken'],
  cancelled: ['cancelled', 'common:status.canceled'],
  interrupted: ['cancelled', 'domain:state.interrupted'],
  stopped: ['cancelled', 'common:status.stopped'],
  rejected: ['cancelled', 'domain:state.rejected'],
  idle: ['idle', 'common:status.idle'],
  pending: ['idle', 'domain:state.notStarted'],
  todo: ['idle', 'domain:state.notReached'],
  unreachable: ['idle', 'domain:state.unreachable'],
  skipped: ['idle', 'domain:state.skipped'],
  unknown: ['warning', 'domain:state.unknown'],
} as const satisfies Record<VisualStateKey, readonly [VisualTone, string]>;

/** Colour + shape + text for a state. Interrupted and cancelled share the hollow square. */
export function stateVisual(state: VisualStateKey): StateVisual {
  const [tone, label] = MAP[state];
  return { tone, shape: SHAPE[tone], label: i18next.t(label), token: TOKEN[tone] };
}
