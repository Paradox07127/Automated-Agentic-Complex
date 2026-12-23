// What the 状态签 and 任务轨 read from agentd's `/desktop/presence` (desktop_presence.py `snapshot`): epoch seconds, ≤3 rows per list.
import i18next from '../../../i18n';
import type { MoodKey } from '../../../ui/game/MoodMark';
import type { NavTarget } from '../../../shell/nav';
import { failOf, type Bar } from '../comm/commReducer';
import type { Ritual } from './useRitual';
import { asObject, finiteNumber, nonEmptyString } from '../../../../../protocol/ui-bridge/values.mts';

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
  runId: string | null;
  backgroundRuns: number;
  /** Her active background runs, each cancellable by run id and generation. */
  background: { runId: string; generation: number; title: string }[];
  /** Epoch seconds the run started. */
  since: number | null;
  /** What her body does and how she feels (`role.body`); null from an agentd that does not send it. */
  body: { activity: string | null; mood: string | null } | null;
  /** agentd's 正在做 line (`role.doing`); null when blank. */
  doing: string | null;
}

interface PresenceSession {
  id: string;
  title: string | null;
  /** desktop_presence.py `_status`: needs_you, error, done or running. */
  status: string;
  /** Waits for a permission answer in its own app, which Agentic Complex cannot give. */
  ownApp: boolean;
  /** Epoch ms. */
  updatedAt: number;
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
  state: string | null;
  since: number | null;
}

export interface PresenceView {
  /** Epoch seconds agentd took the snapshot. */
  sampledAt: number | null;
  role: PresenceRole | null;
  /** Rows plus `_more` per kind. */
  pending: { approvals: number; questions: number };
  /** Observed sessions waiting for a permission answer in their own app; Agentic Complex cannot answer them. */
  observedWaiting: number;
  sessions: PresenceSession[];
  /** The ritual a tap would say now; `since` in epoch ms. */
  ritual: Ritual | null;
  agent: PresenceAgent;
  /** When the running focus session ends (focus.py `presence`), in epoch seconds. */
  focusUntil: number | null;
  thought: PresenceThought | null;
  /** Today's reminder rows (`_more` has none): `dueAt` in epoch seconds; a row without either field counts as due. */
  reminders: { dueAt: number | null; state: string | null }[];
  /** Native could not reach agentd for a while; the rest is the last presence it had. */
  offline: boolean;
  muted: boolean;
  /** Observation is on and not paused. */
  observing: boolean;
}

/** The rows under `key`, with those past the first 3. */
export function count(pending: Record<string, unknown> | null, key: string): number {
  const rows = pending?.[key];
  return (Array.isArray(rows) ? rows.length : 0) + Math.max(0, finiteNumber(pending?.[`${key}_more`]) ?? 0);
}

export function readPresence(raw: unknown): PresenceView {
  const p = asObject(raw);
  const r = asObject(p?.role);
  const pending = asObject(p?.pending);
  const sessions = Array.isArray(p?.sessions) ? p.sessions : [];
  const rit = asObject(p?.ritual);
  const ritualKind = nonEmptyString(rit?.kind);
  const ritualSince = finiteNumber(rit?.since);
  const agent = asObject(p?.agent);
  const thought = asObject(p?.thought);
  const thoughtId = nonEmptyString(thought?.id);
  const thoughtText = nonEmptyString(thought?.text);
  const body = asObject(r?.body);
  return {
    sampledAt: finiteNumber(p?.sampled_at),
    role: r && {
      state: nonEmptyString(r.state) ?? 'idle',
      intention: nonEmptyString(r.intention),
      runId: nonEmptyString(r.run_id),
      backgroundRuns: Math.max(0, finiteNumber(r.background_runs) ?? 0),
      background: (Array.isArray(r.background) ? r.background : []).flatMap((b) => {
        const row = asObject(b);
        const runId = nonEmptyString(row?.run_id);
        const generation = finiteNumber(row?.generation);
        return runId && generation != null ? [{ runId, generation, title: nonEmptyString(row?.title) ?? i18next.t('surfaces:presence.backgroundTask') }] : [];
      }),
      since: finiteNumber(r.since),
      body: body && { activity: nonEmptyString(body.activity), mood: nonEmptyString(body.mood) },
      doing: nonEmptyString(r.doing),
    },
    pending: { approvals: count(pending, 'approvals'), questions: count(pending, 'questions') },
    observedWaiting: Math.max(0, finiteNumber(pending?.observed_waiting) ?? 0),
    sessions: sessions.flatMap((s) => {
      const row = asObject(s);
      const id = nonEmptyString(row?.id);
      return id ? [{ id, title: nonEmptyString(row?.title), status: nonEmptyString(row?.status) ?? 'running', ownApp: row?.own_app === true, updatedAt: typeof row?.updated_at === 'number' ? row.updated_at * 1000 : 0 }] : [];
    }),
    ritual: ritualKind ? { kind: ritualKind, since: ritualSince != null ? ritualSince * 1000 : Date.now() } : null,
    agent: { state: nonEmptyString(agent?.state), since: finiteNumber(agent?.since) },
    focusUntil: finiteNumber(asObject(p?.focus)?.until),
    thought: p?.proactive_speech !== false && thoughtId && thoughtText ? { id: thoughtId, text: thoughtText, offer: nonEmptyString(thought?.offer), reply: nonEmptyString(thought?.reply) } : null,
    reminders: (Array.isArray(pending?.reminders) ? pending.reminders : []).map((x) => ({ dueAt: finiteNumber(asObject(x)?.due_at), state: nonEmptyString(asObject(x)?.state) })),
    offline: p?.offline === true,
    muted: asObject(p?.voice)?.muted === true,
    observing: asObject(p?.observation)?.active === true,
  };
}

/** The presence after native's push `raw`: its `{offline: true}` keeps the last presence, marked offline. */
export function nextPresence(last: unknown, raw: unknown): unknown {
  return asObject(raw)?.offline === true ? { ...asObject(last), offline: true } : raw;
}

/** `role.body.mood` values that have a face of their own. */
const BODY_MOODS: ReadonlySet<string> = new Set(['normal', 'happy', 'sad', 'surprised', 'sleepy', 'low']);

/** What waits on the user or is unseen, in the order the column takes them; offline stands alone. */
type PrimaryKind = 'offline' | 'review' | 'waiting' | 'error' | 'reminder' | 'unread' | 'ritual';

/** One unseen error: what tells it apart, why in one sentence (null: nothing more to say) and the page that shows it. */
interface UnseenError {
  key: string;
  why: string | null;
  to: NavTarget;
}

export interface PrimaryMark {
  kind: PrimaryKind;
  /** waiting: approvals, questions and own-app waits; reminder: due ones; unread: her lines put away unseen; else 0. */
  count: number;
  /** error: the errors it stands for, which stay until seen; the first is the one it tells and opens. */
  errors: UnseenError[];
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

interface ColumnInput {
  collaboration: 'review' | 'active' | undefined;
  /** Errors the user has opened. */
  seen: ReadonlySet<string>;
  /** Her lines and thoughts the bubble put away unseen. */
  unread: number;
  /** Approval cards the bubble shows open: the waiting mark counts only the rest. */
  asking: number;
  /** A voice card is listening. */
  listening: boolean;
  /** A screen read just came back: the eye shows. */
  looked: boolean;
  /** The ritual a tap would claim. */
  ritual: Ritual | null;
  /** The renderer's last `stats.gpu_load`: the GPU is under high load from other programs or from her picture settings. */
  gpuLoad: 'background' | 'settings' | null;
  /** 免打扰, 开会 or observation's pause holds: the moon shows, first, as the one state mark that ends what it tells. */
  quiet: boolean;
}

const PRIMARY_MAX = 3;
const AMBIENT_MAX = 4;
/** Role states that count as her working. */
const RUNNING: ReadonlySet<string> = new Set(['thinking', 'running_tool', 'subagent', 'compacting', 'background']);
/** A done session or run shows its tick this long. */
const CHIP_DONE_MS = 8000;

/** What waits on the user (`primary`) and what she is doing (`ambient`). `bar` is her main line, `now` agentd's clock in epoch ms. */
export function columnOf(p: PresenceView, bar: Bar | null, now: number, { collaboration, seen, unread, asking, listening, looked, ritual, gpuLoad, quiet }: ColumnInput): StatusColumn {
  const mark = (kind: PrimaryKind, rest: Partial<PrimaryMark> = {}): PrimaryMark => ({ kind, count: 0, errors: [], ritual: null, ...rest });
  if (p.offline) return { mood: null, primary: [mark('offline')], ambient: [], until: null };
  const role = p.role?.state ?? 'idle';
  const own = Math.max(p.observedWaiting, p.sessions.filter((s) => s.ownApp).length);
  const asks = Math.max(p.pending.approvals + p.pending.questions, p.sessions.filter((s) => s.status === 'needs_you' && !s.ownApp).length);
  const waiting = asks + own > 0 || role === 'awaiting_approval' || role === 'awaiting_input';
  const runId = p.role?.runId;
  const failures: (UnseenError | false)[] = [
    bar?.phase === 'error' && { key: `line:${bar.id}`, why: failOf(bar).reason, to: { page: 'chat', turn: bar.id } },
    // agentd sends them newest first. A session's next failure moves its updated_at: a new error to see.
    ...p.sessions.filter((s) => s.status === 'error').map((s) => ({
      key: `session:${s.id}:${s.updatedAt}`, why: s.title && `${s.title} │ ${i18next.t('common:status.error')}`, to: { page: 'tasks' as const, sel: s.id },
    })),
    // Her run's id is its line's.
    role === 'error' && { key: `role:${runId ?? p.role?.since ?? ''}`, why: null, to: { page: 'chat', ...(runId && { turn: runId }) } },
    // Her state sums up the sessions and the run above.
    p.agent.state === 'failed' && { key: `agent:${p.agent.since ?? ''}`, why: null, to: { page: 'tasks' } },
  ];
  const errors = failures.filter((e): e is UnseenError => e !== false && !seen.has(e.key));
  // An armed one later today has not rung yet: the stack it opens lists only the ones due.
  const reminders = p.reminders.filter((x) => x.state === 'triggered' || (x.dueAt != null ? x.dueAt * 1000 <= now : x.state == null)).length;
  const primary = [
    collaboration === 'review' ? mark('review', { count: 1 }) : null,
    waiting && (asking === 0 || asks + own > asking) ? mark('waiting', { count: Math.max(1, asks + own - asking) }) : null,
    errors.length > 0 ? mark('error', { errors }) : null,
    reminders > 0 ? mark('reminder', { count: reminders }) : null,
    unread > 0 ? mark('unread', { count: unread }) : null,
    ritual ? mark('ritual', { ritual: ritual.kind }) : null,
  ].filter((m): m is PrimaryMark => m != null);

  const thinking = bar?.phase === 'thinking' || role === 'thinking';
  const working = thinking || RUNNING.has(role);
  const focusLeft = p.focusUntil != null ? p.focusUntil * 1000 - now : 0;
  const finished = [
    ...p.sessions.filter((r) => r.status === 'done').map((r) => r.updatedAt),
    p.agent.state === 'done' && p.agent.since != null ? p.agent.since * 1000 : 0,
  ];
  const doneUntil = Math.max(0, ...finished) + CHIP_DONE_MS;
  const ambient = [
    collaboration === 'active' && 'collaboration',
    quiet && 'quiet',
    p.muted && 'muted',
    listening && 'listening',
    working && 'working',
    !collaboration && (p.observing || looked) && 'watching',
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
