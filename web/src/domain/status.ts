import i18next from '../i18n';
import type { VisualShape, VisualStateKey, VisualTone, WorkState } from './states';

export const isEnded = (t: { state: WorkState }) => t.state === 'done' || t.state === 'failed' || t.state === 'stopped';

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
  awaiting_approval: ['waiting', 'common:status.awaitingApproval'],
  waiting: ['waiting', 'common:status.pending'],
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
