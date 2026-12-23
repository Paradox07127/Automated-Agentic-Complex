// What the 状态签 and 任务轨 show of agentd's `/desktop/presence` (desktop_presence.py `snapshot`): epoch seconds, ≤3 rows per list.
import type { DesktopPresenceResponse } from '../../../bridge/agentd-routes.generated';
import type { StackPayload } from '../../../bridge/protocol';
import i18next from '../../../i18n';
import type { MoodKey } from './MoodMark';
import type { NavTarget } from '../../../shell/nav';
import { failOf, type Bar } from '../comm/commReducer';
import type { Ritual } from './useRitual';

/** Her run's states that count as in progress. */
export const ACTIVE: ReadonlySet<string> = new Set(['thinking', 'running_tool', 'awaiting_approval', 'awaiting_input', 'compacting', 'subagent']);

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
  idle: 'common:status.idle',
} as const;

/** The running tool's category (events.py `tool_category`). */
const TOOL_LABEL = {
  command: 'surfaces:presence.tool.command',
  read: 'surfaces:presence.tool.read',
  write: 'surfaces:presence.tool.write',
  search: 'surfaces:presence.tool.search',
} as const;

/** What her body does while she has no run. */
const ACTIVITY_LABEL = {
  think: 'common:status.thinking',
  wait: 'surfaces:presence.activity.wait',
  sleep: 'surfaces:presence.activity.sleep',
  read: 'surfaces:presence.activity.read',
  reading: 'surfaces:presence.activity.read',
  sit: 'surfaces:presence.activity.sit',
  observe: 'surfaces:presence.activity.observe',
  short_walk: 'surfaces:presence.activity.walk',
  climb_window_top: 'surfaces:presence.activity.climb',
  lean: 'surfaces:presence.activity.lean',
} as const;

const word = <K extends string>(labels: Readonly<Record<string, K>>, key: string | null): K | undefined =>
  key !== null && Object.hasOwn(labels, key) ? labels[key] : undefined;

/** The 正在做 line of the status column, 任务追踪 and 控制台's card. */
export function doingOf(p: DesktopPresence | null): string {
  if (p?.offline) return i18next.t('surfaces:agentd.unreachable');
  const { state, tool, body } = p?.role ?? { state: 'idle', tool: null, body: { activity: null } };
  return i18next.t(
    (state === 'running_tool' && word(TOOL_LABEL, tool)) || (state === 'idle' && word(ACTIVITY_LABEL, body.activity))
      || word(STATE_LABEL, state) || 'surfaces:presence.state.unknown',
  );
}

/** agentd's snapshot as native pushes it; `offline`: native could not reach agentd for a while, and the rest is the last it had,
 *  nothing before the first. */
export type DesktopPresence = Partial<DesktopPresenceResponse> & { offline?: boolean };

type Kind = 'questions' | 'approvals';

/** The rows of `kind`, with those past the first 3. */
export const count = (p: DesktopPresence | null, kind: Kind): number =>
  p?.pending ? p.pending[kind].length + p.pending[`${kind}_more`] : 0;

/** The sessions that wait on the user and have no approval in `cards`, as agentd's `waiting` counts them. */
export const uncarded = (p: DesktopPresence | null, cards: StackPayload['cards']) =>
  (p?.sessions ?? []).filter((s) => s.status === 'needs_you' && !cards.some((c) => c.kind === 'approval' && c.item.display_session === s.id));

/** The presence after native's push: its `{offline: true}` keeps the last presence, marked offline. */
export const nextPresence = (last: DesktopPresence | null, pushed: DesktopPresence): DesktopPresence =>
  pushed.offline ? { ...last, offline: true } : pushed;

/** `role.body.mood` values that have a face of their own. */
const BODY_MOODS: ReadonlySet<string> = new Set(['normal', 'happy', 'sad', 'surprised', 'sleepy', 'low']);

/** What waits on the user or is unseen, in the order the column takes them; offline stands alone. */
type PrimaryKind = 'offline' | 'waiting' | 'error' | 'reminder' | 'unread' | 'ritual';

/** One unseen error: what tells it apart, why in one sentence (null: nothing more to say) and the page that shows it. */
interface UnseenError {
  key: string;
  why: string | null;
  to: NavTarget;
}

export interface PrimaryMark {
  kind: PrimaryKind;
  /** waiting: the shell's count of what is stuck; reminder: due ones; unread: her lines put away unseen; else 0. */
  count: number;
  /** error: the errors it stands for, which stay until seen; the first is the one it tells and opens. */
  errors: UnseenError[];
  /** ritual: its kind (birthday, morning, report). */
  ritual: string | null;
}

/** What reads the user now, which always shows: a collaboration, a recording microphone, the screen being watched. */
type SignKind = 'collaboration' | 'listening' | 'watching';

interface StatusColumn {
  /** Null while offline. */
  mood: MoodKey | null;
  /** At most `PRIMARY_MAX`. */
  primary: PrimaryMark[];
  signs: SignKind[];
}

interface ColumnInput {
  collaboration: 'review' | 'active' | undefined;
  /** Errors the user has opened. */
  seen: ReadonlySet<string>;
  /** Her lines and thoughts the bubble put away unseen. */
  unread: number;
  /** DesktopState `waiting`. */
  waiting: number;
  /** Approval and question cards the bubble shows open: no mark while it shows all that waits. */
  asking: number;
  /** A voice card is listening. */
  listening: boolean;
  /** A screen read just came back: the eye shows. */
  looked: boolean;
  /** The ritual a tap would claim. */
  ritual: Ritual | null;
}

const PRIMARY_MAX = 3;
/** Role states that count as her working. */
const RUNNING: ReadonlySet<string> = new Set(['thinking', 'running_tool', 'subagent', 'compacting', 'background']);

/** Her face, what waits on the user (`primary`) and what reads the user (`signs`). `bar` is her main line, `now` agentd's clock in epoch ms. */
export function columnOf(p: DesktopPresence | null, bar: Bar | null, now: number, { collaboration, seen, unread, waiting, asking, listening, looked, ritual }: ColumnInput): StatusColumn {
  const mark = (kind: PrimaryKind, rest: Partial<PrimaryMark> = {}): PrimaryMark => ({ kind, count: 0, errors: [], ritual: null, ...rest });
  if (p?.offline) return { mood: null, primary: [mark('offline')], signs: [] };
  const role = p?.role?.state ?? 'idle';
  const sessions = p?.sessions ?? [];
  const runId = p?.role?.run_id;
  const failures: (UnseenError | false)[] = [
    bar?.phase === 'error' && { key: `line:${bar.id}`, why: failOf(bar).reason, to: { page: 'chat', turn: bar.id } },
    // agentd sends them newest first. A session's next failure moves its updated_at: a new error to see.
    ...sessions.filter((s) => s.status === 'error').map((s) => ({
      key: `session:${s.id}:${s.updated_at}`, why: null, to: { page: 'tasks' as const, sel: s.id },
    })),
    // Her run's id is its line's.
    role === 'error' && { key: `role:${runId ?? p?.role?.since ?? ''}`, why: null, to: { page: 'chat', ...(runId && { turn: runId }) } },
    // Her state sums up the sessions and the run above.
    p?.agent?.state === 'failed' && { key: `agent:${p.agent.since ?? ''}`, why: null, to: { page: 'tasks' } },
  ];
  const errors = failures.filter((e): e is UnseenError => e !== false && !seen.has(e.key));
  // An armed one later today has not rung yet: the stack it opens lists only the ones due.
  const reminders = (p?.pending?.reminders ?? []).filter((x) => x.state === 'triggered' || x.due_at * 1000 <= now).length;
  const primary = [
    waiting > asking ? mark('waiting', { count: waiting }) : null,
    errors.length > 0 ? mark('error', { errors }) : null,
    reminders > 0 ? mark('reminder', { count: reminders }) : null,
    unread > 0 ? mark('unread', { count: unread }) : null,
    ritual ? mark('ritual', { ritual: ritual.kind }) : null,
  ].filter((m): m is PrimaryMark => m != null);

  const thinking = bar?.phase === 'thinking' || role === 'thinking';
  const working = thinking || RUNNING.has(role);
  const signs: (SignKind | false)[] = [
    collaboration === 'active' && 'collaboration',
    listening && 'listening',
    !collaboration && (p?.observation?.active || looked) && 'watching',
  ];

  const bodyMood = p?.role?.body.mood ?? 'normal';
  const mood: MoodKey =
    errors.length > 0 ? 'troubled'
    : waiting > 0 || role === 'awaiting_approval' || role === 'awaiting_input' ? 'asking'
    : thinking ? 'thinking'
    : working ? 'busy'
    : p?.role?.body.activity === 'sleep' ? 'asleep'
    : BODY_MOODS.has(bodyMood) ? (bodyMood as MoodKey)
    : 'normal';
  return { mood, primary: primary.slice(0, PRIMARY_MAX), signs: signs.filter((k): k is SignKind => k !== false) };
}
