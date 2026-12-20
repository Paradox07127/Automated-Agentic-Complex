// What the 状态签 and 任务轨 read from agentd's `/desktop/presence` (desktop_presence.py `snapshot`): epoch seconds, ≤3 rows per list.
import { sessionName } from '../../../domain';
import i18next from '../../../i18n';
import type { MoodKey } from '../../../ui/game/MoodMark';
import { stackQuery } from '../../stack/stackQuery';
import { presenceSessions } from '../../stack/sessions';
import type { Bar } from '../comm/commReducer';
import type { Ritual } from './useRitual';

/** Session and run states that count as in progress (desktop_presence.py `ACTIVE`). */
export const ACTIVE: ReadonlySet<string> = new Set(['thinking', 'running_tool', 'awaiting_approval', 'awaiting_input', 'compacting', 'subagent']);

/** Short state words; agentd's own labels address the user. */
const STATE_LABEL = {
  thinking: 'common:status.thinking',
  running_tool: 'surfaces:presence.state.runningTool',
  awaiting_approval: 'common:status.awaitingApproval',
  awaiting_input: 'common:status.awaitingAnswer',
  compacting: 'surfaces:presence.state.compacting',
  subagent: 'surfaces:presence.state.subagent',
  done: 'common:status.completed',
  background: 'surfaces:presence.state.background',
  error: 'common:status.error',
  stale: 'surfaces:presence.state.stale',
  idle: 'common:status.idle',
} as const;

export const stateLabel = (state: string): string =>
  i18next.t(Object.hasOwn(STATE_LABEL, state) ? STATE_LABEL[state as keyof typeof STATE_LABEL] : 'surfaces:presence.state.unknown');

interface PresenceRole {
  state: string;
  intention: string | null;
  backend: string | null;
  runId: string | null;
  outcome: string | null;
  additionalRuns: number;
  backgroundRuns: number;
  /** Her active background runs, each cancellable by run id and generation. */
  background: { runId: string; generation: number; title: string }[];
  /** Epoch seconds the run started. */
  since: number | null;
  /** What her body does and how she feels (`role.body`); null from an agentd that does not send it. */
  body: { activity: string | null; mood: string | null } | null;
  /** agentd's 正在做 line (`role.doing`) and her activity word (`role.activity`); null when blank. */
  doing: string | null;
  activity: string | null;
}

interface PresenceSession {
  id: string;
  title: string;
  state: string;
  /** desktop_presence.py `_status`: needs_you, error, done or running. */
  status: string;
  /** Waits for a permission answer in its own app, which Agentic Complex cannot give. */
  ownApp: boolean;
}

/** Her latest thought (thoughts.py `latest`); `offer` is her question, `reply` the user's acceptance. */
export interface PresenceThought {
  id: string;
  text: string;
  offer: string | null;
  reply: string | null;
}

/** Her one state for the status tag (registry.py `agent_state`); `since` in epoch seconds. */
interface PresenceAgent {
  state: 'working' | 'waiting_you' | 'done' | 'failed' | 'idle';
  since: number | null;
  count: number;
}

const AGENT_STATES: ReadonlySet<string> = new Set(['working', 'waiting_you', 'done', 'failed']);

export interface PresenceView {
  /** Epoch seconds agentd took the snapshot. */
  sampledAt: number | null;
  role: PresenceRole | null;
  /** Rows plus `_more` per kind. */
  pending: { approvals: number; questions: number; reviews: number };
  /** Observed sessions waiting for a permission answer in their own app; Agentic Complex cannot answer them. */
  observedWaiting: number;
  sessions: PresenceSession[];
  moreSessions: number;
  /** The ritual a tap would say now; `since` in epoch ms. */
  ritual: Ritual | null;
  agent: PresenceAgent;
  /** The running focus session (focus.py `presence`): `until` in epoch seconds. */
  focus: { until: number; minutes: number } | null;
  thought: PresenceThought | null;
  /** Today's reminder rows (`_more` has none): `dueAt` in epoch seconds; a row without either field counts as due. */
  reminders: { dueAt: number | null; state: string | null }[];
  /** Native could not reach agentd for a while; the rest is the last presence it had. */
  offline: boolean;
  /** The voice service; null from an agentd that does not send it. */
  voice: { state: string; muted: boolean } | null;
  /** `active`: observation is on and not paused. */
  observation: { paused: boolean; active: boolean };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

function count(pending: Obj | null, key: string): number {
  const rows = pending?.[key];
  return (Array.isArray(rows) ? rows.length : 0) + Math.max(0, num(pending?.[`${key}_more`]) ?? 0);
}

export function readPresence(raw: unknown): PresenceView {
  const p = obj(raw);
  const r = obj(p?.role);
  const pending = obj(p?.pending);
  const sessions = Array.isArray(p?.sessions) ? p.sessions : [];
  const rit = obj(p?.ritual);
  const ritualKind = str(rit?.kind);
  const ritualSince = num(rit?.since);
  const agent = obj(p?.agent);
  const agentState = str(agent?.state);
  const focus = obj(p?.focus);
  const focusUntil = num(focus?.until);
  const thought = obj(p?.thought);
  const thoughtId = str(thought?.id);
  const thoughtText = str(thought?.text);
  const voice = obj(p?.voice);
  const voiceState = str(voice?.state);
  const body = obj(r?.body);
  const observation = obj(p?.observation);
  return {
    sampledAt: num(p?.sampled_at),
    role: r && {
      state: str(r.state) ?? 'idle',
      intention: str(r.intention),
      backend: str(r.backend),
      runId: str(r.run_id),
      outcome: str(r.outcome),
      additionalRuns: Math.max(0, num(r.additional_runs) ?? 0),
      backgroundRuns: Math.max(0, num(r.background_runs) ?? 0),
      background: (Array.isArray(r.background) ? r.background : []).flatMap((b) => {
        const row = obj(b);
        const runId = str(row?.run_id);
        const generation = num(row?.generation);
        return runId && generation != null ? [{ runId, generation, title: str(row?.title) ?? i18next.t('surfaces:presence.backgroundTask') }] : [];
      }),
      since: num(r.since),
      body: body && { activity: str(body.activity), mood: str(body.mood) },
      doing: text(r.doing),
      activity: text(r.activity),
    },
    pending: { approvals: count(pending, 'approvals'), questions: count(pending, 'questions'), reviews: count(pending, 'results') },
    observedWaiting: Math.max(0, num(pending?.observed_waiting) ?? 0),
    sessions: sessions.flatMap((s) => {
      const row = obj(s);
      const id = str(row?.id);
      return id ? [{ id, title: str(row?.title) ?? sessionName(), state: str(row?.state) ?? 'idle', status: str(row?.status) ?? 'running', ownApp: row?.own_app === true }] : [];
    }),
    moreSessions: Math.max(0, num(p?.additional_sessions) ?? 0),
    ritual: ritualKind ? { kind: ritualKind, since: ritualSince != null ? ritualSince * 1000 : Date.now() } : null,
    agent:
      agentState && AGENT_STATES.has(agentState)
        ? { state: agentState as PresenceAgent['state'], since: num(agent?.since), count: Math.max(0, num(agent?.count) ?? 0) }
        : { state: 'idle', since: null, count: 0 },
    focus: focusUntil != null ? { until: focusUntil, minutes: num(focus?.minutes) ?? 0 } : null,
    thought: p?.proactive_speech !== false && thoughtId && thoughtText ? { id: thoughtId, text: thoughtText, offer: str(thought?.offer), reply: str(thought?.reply) } : null,
    reminders: (Array.isArray(pending?.reminders) ? pending.reminders : []).map((x) => ({ dueAt: num(obj(x)?.due_at), state: str(obj(x)?.state) })),
    offline: p?.offline === true,
    voice: voiceState ? { state: voiceState, muted: voice?.muted === true } : null,
    observation: { paused: observation?.paused === true, active: observation?.active === true },
  };
}

/** The presence after native's push `raw`: its `{offline: true}` keeps the last presence, marked offline. */
export function nextPresence(last: unknown, raw: unknown): unknown {
  return obj(raw)?.offline === true ? { ...obj(last), offline: true } : raw;
}

/** `role.body.mood` values that have a face of their own. */
const BODY_MOODS: ReadonlySet<string> = new Set(['normal', 'happy', 'sad', 'surprised', 'sleepy', 'low']);

/** What waits on the user or is unseen, in the order the column takes them; offline stands alone. */
type PrimaryKind = 'offline' | 'review' | 'waiting' | 'error' | 'reminder' | 'unread' | 'ritual';

export interface PrimaryMark {
  kind: PrimaryKind;
  /** waiting: approvals, questions and own-app waits; reminder: due ones; unread: her lines put away unseen; else 0. */
  count: number;
  /** error: the errors it stands for, which stay until seen. */
  errors: string[];
  /** ritual: its kind (birthday, morning, report). */
  ritual: string | null;
}

/** What she is doing, state only, in the column's order. */
type AmbientKind = 'collaboration' | 'quiet' | 'muted' | 'listening' | 'working' | 'watching' | 'focus' | 'background' | 'load' | 'done';

export interface AmbientMark {
  kind: AmbientKind;
  /** focus: whole minutes left; background: runs; else 0. */
  count: number;
}

interface StatusColumn {
  /** Null while offline. */
  mood: MoodKey | null;
  /** At most `PRIMARY_MAX`. */
  primary: PrimaryMark[];
  /** At most `AMBIENT_MAX`. */
  ambient: AmbientMark[];
  /** Epoch ms the column next changes by itself (done goes, a focus minute passes); null otherwise. */
  until: number | null;
}

export interface ColumnInput {
  collaboration?: 'review' | 'active' | undefined;
  /** Errors the user has opened. */
  seen?: ReadonlySet<string>;
  /** Her lines and thoughts the bubble put away unseen. */
  unread?: number;
  /** Approval cards the bubble shows open: no waiting mark then. */
  asking?: number;
  /** A voice card is listening. */
  listening?: boolean;
  /** A screen read just came back: the eye shows. */
  looked?: boolean;
  /** The ritual a tap would claim; undefined takes presence's. */
  ritual?: Ritual | null;
  /** The renderer's last `stats.gpu_load`: the GPU is under high load from other programs or from her picture settings. */
  gpuLoad?: 'background' | 'settings' | null;
  /** 免打扰, 开会 or observation's pause holds: the moon shows, first, as the one state mark that ends what it tells. */
  quiet?: boolean;
}

const PRIMARY_MAX = 3;
const AMBIENT_MAX = 4;
/** Role states that count as her working. */
const RUNNING: ReadonlySet<string> = new Set(['thinking', 'running_tool', 'subagent', 'compacting', 'background']);
/** A done session or run shows its tick this long. */
const CHIP_DONE_MS = 8000;

/**
 * The status column beside her: her face, what waits on the user (`primary`) and what she is doing (`ambient`). `bar` is her
 * main line, `now` agentd's clock in epoch ms.
 */
export function columnOf(raw: unknown, bar: Bar | null, now: number, input: ColumnInput = {}): StatusColumn {
  const p = readPresence(raw);
  const mark = (kind: PrimaryKind, rest: Partial<PrimaryMark> = {}): PrimaryMark => ({ kind, count: 0, errors: [], ritual: null, ...rest });
  if (p.offline) return { mood: null, primary: [mark('offline')], ambient: [], until: null };
  const { seen = new Set<string>(), unread = 0, asking = 0, listening = false, looked = false, gpuLoad = null, quiet = false } = input;
  const role = p.role?.state ?? 'idle';
  const own = Math.max(p.observedWaiting, p.sessions.filter((s) => s.ownApp).length);
  const asks = Math.max(p.pending.approvals + p.pending.questions, p.sessions.filter((s) => s.status === 'needs_you' && !s.ownApp).length);
  const waiting = asks + own > 0 || role === 'awaiting_approval' || role === 'awaiting_input';
  const errors = [
    bar?.phase === 'error' ? `line:${bar.id}` : null,
    ...p.sessions.filter((s) => s.status === 'error').map((s) => `session:${s.id}`),
    p.agent.state === 'failed' ? `agent:${p.agent.since ?? ''}` : null,
    role === 'error' ? `role:${p.role?.runId ?? p.role?.since ?? ''}` : null,
  ].filter((k): k is string => k != null && !seen.has(k));
  const ritual = input.ritual === undefined ? p.ritual : input.ritual;
  // An armed one later today has not rung yet: the stack it opens lists only the ones due.
  const reminders = p.reminders.filter((x) => x.state === 'triggered' || (x.dueAt != null ? x.dueAt * 1000 <= now : x.state == null)).length;
  const primary = [
    input.collaboration === 'review' ? mark('review', { count: 1 }) : null,
    waiting && asking === 0 ? mark('waiting', { count: Math.max(1, asks + own) }) : null,
    errors.length > 0 ? mark('error', { errors }) : null,
    reminders > 0 ? mark('reminder', { count: reminders }) : null,
    unread > 0 ? mark('unread', { count: unread }) : null,
    ritual ? mark('ritual', { ritual: ritual.kind }) : null,
  ].filter((m): m is PrimaryMark => m != null);

  const thinking = bar?.phase === 'thinking' || role === 'thinking';
  const working = thinking || RUNNING.has(role);
  const focusLeft = p.focus ? p.focus.until * 1000 - now : 0;
  const finished = [
    ...presenceSessions(raw).rows.filter((r) => r.status === 'done').map((r) => r.updatedAt),
    p.agent.state === 'done' && p.agent.since != null ? p.agent.since * 1000 : 0,
  ];
  const doneUntil = Math.max(0, ...finished) + CHIP_DONE_MS;
  const ambient = [
    input.collaboration === 'active' && 'collaboration',
    quiet && 'quiet',
    p.voice?.muted === true && 'muted',
    listening && 'listening',
    working && 'working',
    !input.collaboration && (p.observation.active || looked) && 'watching',
    focusLeft > 0 && 'focus',
    (p.role?.backgroundRuns ?? 0) > 0 && 'background',
    gpuLoad != null && 'load',
    now < doneUntil && 'done',
  ]
    .filter((k): k is AmbientKind => k !== false)
    .slice(0, AMBIENT_MAX)
    .map((kind) => ({ kind, count: kind === 'focus' ? Math.ceil(focusLeft / 60_000) : kind === 'background' ? (p.role?.backgroundRuns ?? 0) : 0 }));
  // The next whole minute of focus left goes at `focusLeft % 60 s` from now.
  const changes = [now < doneUntil ? doneUntil : null, focusLeft > 0 ? now + (focusLeft % 60_000 || 60_000) : null].filter((t): t is number => t != null);

  const activity = p.role?.body?.activity;
  const bodyMood = p.role?.body?.mood ?? 'normal';
  const mood: MoodKey =
    errors.length > 0 ? 'troubled'
    : waiting ? 'asking'
    : thinking ? 'thinking'
    : working ? 'busy'
    : activity === 'sleep' ? 'asleep'
    : BODY_MOODS.has(bodyMood) ? (bodyMood as MoodKey)
    : 'normal';
  return { mood, primary: primary.slice(0, PRIMARY_MAX), ambient, until: changes.length > 0 ? Math.min(...changes) : null };
}

/** `demo=` of a desktop page on the fake bridge; null under the shell. */
export function fakeDemo(): string | null {
  return window.agenticComplex ? null : stackQuery().get('demo');
}
