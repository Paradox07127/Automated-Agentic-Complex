import i18next from '../i18n';
import type { EffectiveState, RunState, SessionState, VisualShape, VisualStateKey, VisualTone } from './states';
import type { Session, Task } from './work';

/** What `effectiveState` needs besides the task row. Every page passes the same three sources. */
interface EffectiveContext {
  /** Live run per task id (presence / overview running rows). */
  activeRuns?: Readonly<Record<string, { state: RunState } | undefined>>;
  /** `/sessions` rows. */
  sessions?: ReadonlyArray<{ task_id: string | null; state: SessionState }>;
  /** Unresolved approvals and questions. */
  pending?: ReadonlyArray<{ task_id: string | null; resolved?: boolean }>;
}

/** An own session's turn is running (own.py LIVE_STATES, and a turn still starting). */
const TURN_LIVE = ['accepted', 'running', 'thinking', 'running_tool', 'awaiting_approval'];

const awaitingRun = (state: RunState | undefined) => state != null && (state.startsWith('awaiting') || state === 'waiting_user');
const awaitingSession = (state: SessionState | undefined) => state === 'awaiting_approval' || state === 'awaiting_input';

/** `open`: an unresolved pending item names the task. */
function stateOf(task: Pick<Task, 'status'>, open: boolean, session: { state: SessionState } | undefined, run: RunState | undefined): EffectiveState {
  if (task.status === 'denied') return 'failed';
  if (['interrupted', 'cancelled', 'expired'].includes(task.status)) return 'stopped';
  // A coding task that ended goes on in its own session when the user writes to it.
  const again = session != null && TURN_LIVE.includes(session.state);
  if (task.status === 'failed' && !again) return 'failed';
  if (task.status === 'succeeded' && !open && !again) return 'done';
  if (task.status === 'proposed' || task.status === 'waiting_user' || awaitingRun(run) || awaitingSession(session?.state) || open) {
    return 'waiting';
  }
  if (session?.state === 'idle') return 'idle';
  if (session?.state === 'error') return 'failed';
  return 'running';
}

export function effectiveState(task: Pick<Task, 'id' | 'status'>, ctx: EffectiveContext = {}): EffectiveState {
  const open = !!ctx.pending?.some((p) => p.task_id === task.id && !p.resolved);
  return stateOf(task, open, ctx.sessions?.find((s) => s.task_id === task.id), ctx.activeRuns?.[task.id]?.state);
}

/** jobs.py cancel settles a job only from these. */
const JOB_STOP = ['queued', 'running', 'waiting_user', 'interrupted'];

/** Tasks a stop can apply to, by the route stopOne takes: a job agentd can cancel, an own session's live turn, else a live row. */
export function stoppable(t: Task, view: { sessions: Session[] }): boolean {
  if (t.source === 'ext') return false;
  if (t.job_id) return JOB_STOP.includes(t.status);
  if (t.target === 'character' && t.task_id) return t.status === 'running';
  const session = view.sessions.find((s) => s.own && s.task_id === t.id);
  if (session) return TURN_LIVE.includes(session.state);
  return ['running', 'queued', 'waiting_user'].includes(t.status);
}

interface StateVisual {
  tone: VisualTone;
  shape: VisualShape;
  /** Text channel, always shown or read out. */
  label: string;
}

const SHAPE: Record<VisualTone, VisualShape> = {
  ok: 'check',
  failed: 'square',
  warning: 'triangle',
  waiting: 'diamond',
  running: 'ring',
  idle: 'dot',
  cancelled: 'hollow-square',
};

const MAP = {
  queued: ['idle', 'domain:state.queued'],
  thinking: ['running', 'common:status.thinking'],
  running_tool: ['running', 'domain:state.runningTool'],
  running: ['running', 'common:status.inProgress'],
  in_progress: ['running', 'common:status.inProgress'],
  current: ['running', 'domain:state.current'],
  awaiting_input: ['waiting', 'common:status.awaitingAnswer'],
  waiting_user: ['waiting', 'common:status.awaitingAnswer'],
  proposed: ['waiting', 'common:status.awaitingApproval'],
  approved: ['idle', 'domain:state.approved'],
  denied: ['failed', 'domain:state.denied'],
  expired: ['cancelled', 'domain:state.expired'],
  awaiting_approval: ['waiting', 'common:status.awaitingApproval'],
  waiting: ['waiting', 'common:status.pending'],
  produced: ['waiting', 'domain:state.produced'],
  presented: ['waiting', 'domain:state.produced'],
  viewed: ['waiting', 'domain:state.produced'],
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
  idle: ['idle', 'common:status.idle'],
  pending: ['idle', 'domain:state.notStarted'],
  todo: ['idle', 'domain:state.notReached'],
  unreachable: ['idle', 'domain:state.unreachable'],
  skipped: ['idle', 'domain:state.skipped'],
  unknown: ['warning', 'domain:state.unknown'],
} as const satisfies Record<VisualStateKey, readonly [VisualTone, string]>;

export function stateVisual(state: VisualStateKey): StateVisual {
  const [tone, label] = MAP[state];
  return { tone, shape: SHAPE[tone], label: i18next.t(label) };
}
