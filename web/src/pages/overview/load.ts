import { getBridge, type AgentdConnection } from '../../bridge';
import { get } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { readDiagState } from '../../data/diag';
import {
  fromApproval,
  fromCodingReview,
  fromDelivery,
  fromDeliveryReview,
  fromInteraction,
  fromLedgerTask,
  fromSession,
  fromTaskRow,
  indexActiveRuns,
  isoToMsOrNull,
  isCodingReview,
  isReviewableDelivery,
  mergeTasks,
  secToMs,
  type ActiveRun,
  type CharacterState,
  type Delivery,
  type PendingItem,
  type RunState,
  type Session,
  type Task,
  type WireCharacterState,
  type WireRun,
  type WireSession,
} from '../../domain';
import { dayKey } from '../../domain/time';
import { nextReminder } from './briefModel';
import { orNone } from './errors';
import { roleOf, type RoleNow } from './role';
import type { WireAgentSnapshot, WireCommitment, WireState } from './wire';

export interface Reminder {
  id: string;
  title: string;
  due_at: number;
  /** Already announced: triggered, fulfilled or missed. */
  triggered: boolean;
  /** When its card was first on screen since it last came due. */
  seen_at: number | null;
}

type CharacterMood = Pick<CharacterState, 'energy' | 'valence' | 'engagement' | 'labels'>;

export interface Pause {
  paused_until: number | null;
  quiet_until: number | null;
  meeting: boolean;
}

/** What the overview shows, put together from agentd's reads and the bridge. A null region could not be read. */
export interface OverviewSnapshot {
  /** Clock when `/agent/snapshot` was read; approval countdowns count from it. */
  now: number;
  connection: AgentdConnection;
  /** `/agent/snapshot` cursor `<stream_epoch>-<seq>`: the feed is read after it. */
  seq: string;
  pending: PendingItem[];
  tasks: Task[];
  active_runs: Record<string, ActiveRun>;
  sessions: Session[];
  deliveries: Delivery[];
  reminders: Reminder[];
  character: { id?: string | null; name: string | null; en?: string | null; head?: string | null; mood: CharacterMood | null };
  /** The role band's live line (/diag/state). */
  role: RoleNow | null;
  pause: Pause | null;
}

export const clock = appNow;

/** One side read on its own: a failed read, or a reply its adapter cannot read, blanks only its region. */
function part<W, D>(r: PromiseSettledResult<W>, adapt: (w: W) => D): D | null {
  if (r.status === 'rejected') return null;
  try {
    return adapt(r.value);
  } catch {
    return null;
  }
}

/** The version the task row names, else the newest listed one of its task. */
function isCurrent(d: Delivery, all: readonly Delivery[], tasks: readonly Task[]): boolean {
  const named = tasks.find((t) => t.id === d.task_id)?.delivery;
  return named ? named.id === d.id : !all.some((x) => x.task_id === d.task_id && x.version > d.version);
}

/** Session states with work in progress, as the run state their row shows. */
const LIVE_SESSION: Readonly<Record<string, RunState>> = {
  running: 'running',
  accepted: 'running',
  thinking: 'thinking',
  running_tool: 'running_tool',
  awaiting_approval: 'awaiting_approval',
  awaiting_input: 'awaiting_input',
  error: 'error',
};

/** Own coding sessions have no `/agent/runs` row; their task's live line comes from `/sessions`. */
function sessionRuns(sessions: readonly Session[], tasks: readonly Task[]): Record<string, ActiveRun> {
  const out: Record<string, ActiveRun> = {};
  for (const s of sessions) {
    const state = s.own ? LIVE_SESSION[s.state] : undefined;
    const t = state ? tasks.find((x) => x.id === s.task_id && x.ended_at == null) : undefined;
    if (!state || !t) continue;
    out[t.id] = { run_id: s.id, task_id: t.task_id, generation: 0, conversation_id: null, state, phase: null, started_at: t.started_at ?? t.created_at, since: s.since, plan: null };
  }
  return out;
}

type TimedCommitment = WireCommitment & { due_at: number };

const reminderOf = (c: TimedCommitment): Reminder => ({
  id: c.id,
  title: c.text,
  due_at: secToMs(c.due_at),
  triggered: c.state !== 'armed',
  seen_at: c.seen_at === null ? null : secToMs(c.seen_at),
});

/** Armed timed reminders, and today's that already went off (drawn greyed on the brief's ruler); one waiting for a trigger has no time to draw. */
const shownReminder = (c: WireCommitment, now: number): c is TimedCommitment =>
  c.due_at !== null && (c.state === 'armed' || (c.state !== 'cancelled' && dayKey(secToMs(c.due_at)) === dayKey(now)));

/** `/agent/snapshot` with the clock and connection it was read at. */
export interface SnapshotRead {
  now: number;
  connection: AgentdConnection;
  wire: WireAgentSnapshot;
}

/** 待处理 reads `/agent/snapshot` alone, so approvals never wait for the other reads. `demo` and `fail` only reach the mock. */
export async function readSnapshot(demo: string | null, fail: boolean): Promise<SnapshotRead> {
  const connection = await getBridge().agentd.connection();
  const now = clock();
  const fake = !window.agenticComplex;
  const wire = await get<WireAgentSnapshot>(`/agent/snapshot${fake ? `?demo=${demo ?? ''}${fail ? '&fail=1' : ''}` : ''}`);
  return { now, connection, wire };
}

export interface RunningRead {
  sessions: Session[];
  runs: WireRun[];
}

/** 进行中: `/sessions` with 智能体会话 on and `/agent/runs` with 派发任务与定时任务 on; one that is off reads empty. */
export async function readRunning(on: { sessions: boolean; runs: boolean }): Promise<RunningRead> {
  const [s, r] = await Promise.all([
    on.sessions ? orNone(get<{ sessions: WireSession[] }>('/sessions'), { sessions: [] }) : { sessions: [] },
    on.runs ? orNone(get<{ runs: WireRun[] }>('/agent/runs'), { runs: [] }) : { runs: [] },
  ]);
  return { sessions: s.sessions.map(fromSession), runs: r.runs };
}

/** The role band's reads; each blanks only its own part. */
export type RoleRead = Pick<OverviewSnapshot, 'character' | 'role' | 'pause'> & { connection: AgentdConnection };

/** `/state`, `/character/state`, `/diag/state` and the bridge's character list. */
export async function readRole(demo: string | null): Promise<RoleRead> {
  const bridge = getBridge();
  const fake = !window.agenticComplex;
  const [connection, [state, character, diag, profiles]] = await Promise.all([
    bridge.agentd.connection(),
    Promise.allSettled([
      get<WireState>(`/state${fake && demo ? `?demo=${demo}` : ''}`),
      get<WireCharacterState>('/character/state'),
      readDiagState(),
      bridge.character.list(),
    ]),
  ]);
  return {
    connection,
    character: {
      name: part(profiles, (list) => list.find((c) => c.active)?.name ?? null),
      ...part(profiles, (list) => ({ id: list.find((c) => c.active)?.id ?? null, en: list.find((c) => c.active)?.en ?? null, head: list.find((c) => c.active)?.head ?? null })),
      mood: part(character, (c) => ({ energy: c.energy, valence: c.valence, engagement: c.engagement, labels: c.labels ?? { energy: '', mood: '', engagement: '' } })),
    },
    role: part(diag, roleOf),
    pause: part(state, (st) => ({
      paused_until: isoToMsOrNull(st.observation.paused_until),
      quiet_until: isoToMsOrNull(st.observation.quiet_until),
      meeting: st.observation.meeting,
    })),
  };
}

/** The section reads that have answered so far; a missing one leaves its part empty. */
interface OverviewParts {
  snapshot?: SnapshotRead | undefined;
  running?: RunningRead | undefined;
  role?: RoleRead | undefined;
}

const NO_ROLE: RoleRead = { connection: 'connected', character: { name: null, mood: null }, role: null, pause: null };

/** The page's view of the section reads; each section shows only once its own read has answered. */
export function overviewOf(p: OverviewParts): OverviewSnapshot {
  const now = p.snapshot?.now ?? clock();
  const s = p.snapshot?.wire;
  const wireRuns = p.running?.runs ?? [];
  const sessions = p.running?.sessions ?? [];
  const ledger = s?.tasks?.tasks ?? [];
  const rows = s?.personal_tasks?.tasks ?? [];
  const tasks = mergeTasks(
    rows.map((r) => fromTaskRow(r, ledger.find((l) => l.task_id === r.task_id), wireRuns.find((x) => x.run_id === r.run_id))),
    ledger.map(fromLedgerTask),
    sessions,
  );
  const deliveries = (s?.deliveries?.deliveries ?? []).map(fromDelivery);
  const pending: PendingItem[] = [
    ...(s?.interactions?.requests ?? []).map((q) => fromInteraction(q, now)),
    ...(s?.approvals?.approvals ?? []).map((a) => fromApproval(a, now)),
    ...deliveries.filter((d) => isReviewableDelivery(d, tasks.find((t) => t.id === d.task_id)) && isCurrent(d, deliveries, tasks)).map((d) => fromDeliveryReview(d, tasks.find((t) => t.id === d.task_id))),
    ...tasks.filter(isCodingReview).map(fromCodingReview),
  ];
  const { connection: roleConnection, ...role } = p.role ?? NO_ROLE;
  const connection = p.snapshot?.connection ?? roleConnection;


  return {
    now,
    connection,
    seq: s ? `${s.stream_epoch}-${s.seq}` : '',
    pending,
    tasks,
    active_runs: { ...indexActiveRuns(wireRuns, tasks), ...sessionRuns(sessions, tasks) },
    sessions,
    deliveries,
    reminders: (s?.commitments?.commitments ?? []).filter((c) => shownReminder(c, now)).map(reminderOf),
    ...role,
  };
}

/** `state=empty`: the same role band with no work anywhere. */
export function emptyWork(s: OverviewSnapshot): OverviewSnapshot {
  return { ...s, pending: [], tasks: [], active_runs: {}, sessions: [], deliveries: [], reminders: [] };
}

/** `demo=sparse` on the fake bridge: a quiet day, nothing waiting or running, one reminder ahead. */
export function sparseWork(s: OverviewSnapshot): OverviewSnapshot {
  const next = nextReminder(s.reminders, s.now);
  return { ...emptyWork(s), reminders: next ? [next] : [] };
}
