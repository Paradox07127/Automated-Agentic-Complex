// What the status column shows of agentd's `/desktop/presence` (desktop_presence.py `snapshot`): epoch seconds, ≤3 rows per list.
import type { DesktopPresenceResponse } from '../../../bridge/agentd-routes.generated';
import type { StackPayload } from '../../../bridge/protocol';
import i18next from '../../../i18n';
import type { MarkShape } from '../../../ui/game/StatusMark';
import type { MoodKey } from './MoodMark';
import type { NavTarget } from '../../../shell/nav';
import { AGENT_NAME } from '../../../domain';
import { failureReason } from '../../../domain/adapt/runs';
import { failOf, type Bar } from '../comm/commReducer';

/** Her run's states that count as in progress. */
export const ACTIVE: ReadonlySet<string> = new Set(['thinking', 'running_tool', 'awaiting_approval', 'awaiting_input', 'compacting', 'subagent']);

/** One thing that goes on now: her run, a feature of the app or what her body does. */
export interface Doing {
  key: 'look' | 'run' | 'speaking' | 'cards' | 'jobs' | `agent:${string}` | Task | 'downloads' | 'body' | 'focus' | `dailies:${'endfield' | 'arknights'}`;
  label: string;
  /** Null: the column has no mark for it, as her face or another mark shows it. */
  shape: MarkShape | null;
  /** Work, not only what her body does. */
  work: boolean;
  /** Its tip's lines after the label. */
  more?: string[];
  /** Where a click on it leads. */
  to?: NavTarget;
}

type Role = DesktopPresenceResponse['role'];
type Tool = Exclude<Role['tool'], null>;
type Activity = Exclude<Role['body']['activity'], null>;
type Task = DesktopPresenceResponse['tasks'][number];
type Word = readonly [string, MarkShape | null];

/** Her run's states. */
const STATE = {
  thinking: ['common:status.thinking', 'thinking'],
  running_tool: ['surfaces:presence.state.runningTool', 'working'],
  awaiting_approval: ['common:status.awaitingApproval', null],
  awaiting_input: ['common:status.awaitingAnswer', null],
  compacting: ['surfaces:presence.state.compacting', 'tidying'],
  subagent: ['surfaces:presence.state.subagent', 'assigning'],
  done: ['common:status.completed', null],
  // The mark of her background tasks tells it.
  background: ['surfaces:presence.state.background', null],
  error: ['common:status.error', null],
  idle: ['common:status.idle', null],
} as const satisfies Record<string, Word>;

/** The running tool's kind (desktop_presence.py `tool_kind`). */
const TOOL = {
  command: ['surfaces:presence.tool.command', 'command'],
  read: ['surfaces:presence.tool.read', 'file'],
  write: ['surfaces:presence.tool.write', 'editing'],
  search: ['surfaces:presence.tool.search', 'searching'],
  web: ['surfaces:presence.tool.web', 'web'],
  recall: ['surfaces:presence.tool.recall', 'recall'],
  look: ['surfaces:presence.tool.look', 'watching'],
  control: ['surfaces:presence.tool.control', 'hand'],
  guide: ['surfaces:presence.tool.guide', 'pointer'],
  move: ['surfaces:presence.tool.move', 'gesture'],
  outfit: ['surfaces:presence.tool.outfit', 'outfit'],
  remember: ['surfaces:presence.tool.remember', 'bookmark'],
  schedule: ['surfaces:presence.tool.schedule', 'clock'],
  focus: ['surfaces:presence.tool.focus', 'timer'],
  dailies: ['surfaces:presence.tool.dailies', 'dailies'],
  cards: ['features:character.doing.cards', 'cards'],
  dispatch: ['surfaces:presence.tool.dispatch', 'assigning'],
  manual: ['surfaces:presence.tool.manual', 'help'],
  settings: ['surfaces:presence.tool.settings', 'settings'],
  mcp: ['surfaces:presence.tool.mcp', 'addon'],
  other: STATE.running_tool,
} as const satisfies Record<Tool, Word>;

/** What her body does while she has no run (desktop_presence.py `_activity`). */
const ACTIVITY = {
  cards: ['features:character.doing.cards', 'cards'],
  // The column is away while she dances or follows a video.
  dance: ['features:character.doing.dance', null],
  mimic: ['features:character.doing.mimic', null],
  observe: ['features:character.doing.observe', 'watching'],
  tea: ['features:character.doing.tea', 'tea'],
  read: ['features:character.doing.read', 'book'],
  accompany: ['features:character.doing.accompany', 'company'],
  sit: ['features:character.doing.sit', 'seat'],
  window_top: ['features:character.doing.window_top', 'seat'],
  short_walk: ['features:character.doing.short_walk', 'walking'],
  sleep: ['features:character.doing.sleep', null],
} as const satisfies Record<Activity, Word>;

/** The app's features at work (desktop_presence.py `TASKS`): first what the user started or waits for, then her own upkeep. */
const ASKED = {
  look: ['surfaces:presence.task.look', 'watching'],
  motion: ['surfaces:presence.task.motion', 'motion'],
  capture: ['surfaces:presence.task.capture', 'film'],
  check: ['surfaces:presence.task.check', 'shield'],
} as const satisfies Partial<Record<Task, Word>>;
const UPKEEP = {
  thought: ['surfaces:presence.task.thought', 'idea'],
  letter: ['surfaces:presence.task.letter', 'editing'],
  brief: ['surfaces:presence.task.brief', 'brief'],
  memory: ['surfaces:presence.task.memory', 'memory'],
  screen_log: ['surfaces:presence.task.screen_log', 'screen'],
  habits: ['surfaces:presence.task.habits', 'repeat'],
} as const satisfies Record<Exclude<Task, keyof typeof ASKED>, Word>;

/** The coding agents with a logo of their own. */
const AGENT: Readonly<Record<string, MarkShape>> = { claude: 'claude', codex: 'codex' };

const runOf = (state: string, tool: Tool | null): Doing => {
  const [label, shape] = (state === 'running_tool' && tool && TOOL[tool]) || (Object.hasOwn(STATE, state) ? STATE[state as keyof typeof STATE] : (['surfaces:presence.state.unknown', null] as const));
  return { key: 'run', label: i18next.t(label), shape, work: shape !== null };
};
const bodyOf = (activity: Activity): Doing => {
  const [label, shape] = ACTIVITY[activity];
  return { key: activity === 'cards' ? 'cards' : 'body', label: i18next.t(label), shape, work: false };
};

/** What a tool of hers does. */
export const toolWord = (tool: Tool): string => runOf('running_tool', tool).label;

/** What she does now, for 控制台's card and her face's tip. */
export const doingOf = (p: DesktopPresence | null): Doing => {
  if (p?.offline) return { key: 'run', label: i18next.t('common:status.notConnected'), shape: null, work: false };
  const role = p?.role;
  return role && (role.state !== 'idle' || role.body.activity === null) ? runOf(role.state, role.tool) : role?.body.activity ? bodyOf(role.body.activity) : runOf('idle', null);
};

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

/** Where a coding session is shown: one she dispatched with her work, the user's own on 会话, and that tab alone without one. */
export const sessionTarget = (id: string | null): NavTarget => ({ page: 'tasks', ...(!id?.startsWith('own:') && { tab: 'sessions' }), ...(id !== null && { sel: id }) });

/** The presence after native's push: its `{offline: true}` keeps the last presence, marked offline. */
export const nextPresence = (last: DesktopPresence | null, pushed: DesktopPresence): DesktopPresence =>
  pushed.offline ? { ...last, offline: true } : pushed;

/** `role.body.mood` values that have a face of their own. */
const BODY_MOODS: ReadonlySet<string> = new Set([
  'low', 'down', 'normal', 'pleased', 'happy', 'delighted', 'lively', 'lazy', 'sad', 'surprised', 'sleepy',
]);

/** What waits on the user or is unseen, in the order the column takes them; offline stands alone. */
type PrimaryKind = 'offline' | 'waiting' | 'error' | 'reminder' | 'unread';

/** One unseen error: what tells it apart, why in one sentence and the page that shows it. */
interface UnseenError {
  key: string;
  why: string;
  to: NavTarget;
}

export interface PrimaryMark {
  kind: PrimaryKind;
  /** waiting: the shell's count of what is stuck; reminder: due ones; unread: her lines put away unseen; else 0. */
  count: number;
  /** error: the errors it stands for, which stay until seen; the first is the one it tells and opens. */
  errors: UnseenError[];
}

/** What the user started that has her attention or reads the user, which always shows: a collaboration, 一起看, a recording microphone. */
type SignKind = 'collaboration' | 'watch' | 'listening';

interface StatusColumn {
  /** Null while offline. */
  mood: MoodKey | null;
  /** What goes on now, first what matters most to the user; at most as many as the column has room for. */
  doing: Doing[];
  /** What goes on too and has no room: the last of `doing` tells it. */
  folded: Doing[];
  /** At most `PRIMARY_MAX`. */
  primary: PrimaryMark[];
  signs: SignKind[];
}

interface ColumnInput {
  collaboration: 'review' | 'active' | undefined;
  /** 一起看 goes on. */
  watch: boolean;
  /** Errors the user has opened. */
  seen: ReadonlySet<string>;
  /** Her lines and thoughts the bubble put away unseen. */
  unread: number;
  /** DesktopState `waiting`. */
  waiting: number;
  /** Approval and question cards the bubble shows open: no mark while it shows all that waits. */
  asking: number;
  /** The reminders the bubble shows open. */
  told: ReadonlySet<string>;
  /** A voice card is listening. */
  listening: boolean;
  /** The eye still shows for a glance or a screen read just over; a glance gives way to work. */
  eye: 'glance' | 'read' | null;
  /** Her voice plays. */
  speaking: boolean;
  downloads: number;
  /** 有事才显示: of what goes on, only a screen read shows. */
  auto: boolean;
}

/** The round or the break of the focus session and the minutes left in it, null when none runs. */
export function focusLine(p: DesktopPresence | null, now: number): string | null {
  if (!p?.focus) return null;
  const { until, round, rounds, resting } = p.focus, minutes = Math.ceil((until * 1000 - now) / 60_000);
  if (minutes <= 0) return null;
  return rounds === 1 ? i18next.t('surfaces:chip.focus', { minutes }) : i18next.t(resting ? 'surfaces:chip.focusBreak' : 'surfaces:chip.focusRound', { round, rounds, minutes });
}

const PRIMARY_MAX = 3;
const DOING_MAX = 3;
/** The marks under her face that CHIP_COLUMN has room for. */
const MARKS_MAX = 5;

/** Her face, what she does, what waits on the user (`primary`) and what reads the user (`signs`). `bar` is her main line, `now` agentd's clock in epoch ms. */
export function columnOf(p: DesktopPresence | null, bar: Bar | null, now: number, { collaboration, watch, seen, unread, waiting, asking, told, listening, eye, speaking, downloads, auto }: ColumnInput): StatusColumn {
  const mark = (kind: PrimaryKind, rest: Partial<PrimaryMark> = {}): PrimaryMark => ({ kind, count: 0, errors: [], ...rest });
  if (p?.offline) return { mood: null, doing: [], folded: [], primary: [mark('offline')], signs: [] };
  const sessions = p?.sessions ?? [];
  const t = i18next.t;
  // 错误记录 has every failed turn; the chat has only those that answer the user.
  const recordOf = (turn: string): NavTarget => ({ page: 'diag', turn });
  const failures: (UnseenError | false)[] = [
    // A line's id is its run's.
    bar?.phase === 'error' && { key: `run:${bar.id}`, why: failOf(bar).reason, to: bar.reason ? recordOf(bar.id) : { page: 'chat', turn: bar.id } },
    // agentd sends them newest first. A session's next failure moves its updated_at: a new error to see.
    ...sessions.filter((s) => s.status === 'error').map((s) => ({
      key: `session:${s.id}:${s.updated_at}`, why: t('surfaces:chip.sessionFailed'), to: sessionTarget(s.id),
    })),
    ...(p?.role?.failed ?? []).map((r) => ({
      key: `run:${r.run_id}`, why: failureReason({ code: r.code }, r.error, t('chat:turn.failedUnknown')).reason,
      to: r.job_id !== null ? { page: 'tasks' as const, sel: r.job_id } : recordOf(r.run_id),
    })),
  ];
  const errors = failures.filter((e): e is UnseenError => e !== false && !seen.has(e.key));
  // An armed one later today has not rung yet: the stack it opens lists only the ones due.
  const reminders = (p?.pending?.reminders ?? []).filter((x) => (x.state === 'due' || x.at * 1000 <= now) && !told.has(x.id)).length;
  const primary = [
    waiting > asking ? mark('waiting', { count: waiting }) : null,
    errors.length > 0 ? mark('error', { errors }) : null,
    reminders > 0 ? mark('reminder', { count: reminders }) : null,
    unread > 0 ? mark('unread', { count: unread }) : null,
  ].filter((m): m is PrimaryMark => m != null);

  const role = p?.role, activity = role?.body.activity ?? null, background = role?.background ?? [];
  // Her line says that she thinks before agentd's next presence does.
  const thinking = bar?.phase === 'thinking' || role?.state === 'thinking';
  const work = runOf(role?.state ?? 'idle', role?.tool ?? null), run = thinking && !work.work ? runOf('thinking', null) : work;
  const agents = (p?.agents ?? []).map((a): Doing => ({
    key: `agent:${a.agent}`, label: t('surfaces:presence.agent', { agent: AGENT_NAME[a.agent] ?? a.agent, count: a.sessions }), shape: AGENT[a.agent] ?? 'command', work: true, more: a.titles, to: sessionTarget(a.session_id),
  }));
  const tasks = p?.tasks ?? [];
  const feature = (words: Partial<Record<Task, Word>>) => tasks.flatMap((key): Doing[] => {
    const word = words[key];
    return word ? [{ key, label: t(word[0] as 'surfaces:presence.task.look'), shape: word[1], work: true }] : [];
  });
  const focus = focusLine(p, now);
  const dailies = (p?.dailies ?? []).map(({ game: id, task, done, total, stopping }): Doing => {
    const game = t(`surfaces:chip.dailiesGame.${id}`);
    return {
      key: `dailies:${id}`, shape: 'dailies', work: true, ...(task !== null && { more: [task] }),
      label: stopping ? t('surfaces:chip.dailiesStopping', { game }) : total > 0 ? t('surfaces:chip.dailies', { game, done, total }) : t('surfaces:chip.dailiesOpening', { game }),
    };
  });
  const shows = eye === 'glance' ? 'observe' : activity;
  // Beside work of hers her pose tells nothing, and her company nothing beside what she keeps company to.
  // 一起看's own mark tells what she looks at.
  const body = shows !== null && shows !== 'cards' && !(shows === 'observe' && watch) && !run.work && !speaking && !(shows === 'accompany' && (agents.length > 0 || focus !== null));
  // The order is the priority: what she does for the user now, what works for them behind, what she does by herself.
  const going = [
    eye === 'read' && { ...bodyOf('observe'), key: 'look' as const },
    // A collaboration's own mark tells what she does in it.
    !collaboration && run.work && run,
    !collaboration && !run.work && speaking && { key: 'speaking' as const, label: t('surfaces:presence.speaking'), shape: 'speaking' as const, work: false },
    activity === 'cards' && bodyOf('cards'),
    ...dailies,
    background.length > 0 && { key: 'jobs' as const, label: t('surfaces:chip.background', { count: background.length }), shape: 'job' as const, work: true },
    ...agents,
    ...feature(eye === 'read' ? { ...ASKED, look: undefined } : ASKED),
    downloads > 0 && { key: 'downloads' as const, label: t('surfaces:presence.downloads', { count: downloads }), shape: 'download' as const, work: true },
    !collaboration && body && bodyOf(shows),
    focus !== null && { key: 'focus' as const, label: focus, shape: 'timer' as const, work: false },
    ...feature(UPKEEP),
  ].filter((d) => d !== false && d.shape !== null && (!auto || d.key === 'look')) as Doing[];
  const signs = ([
    collaboration === 'active' && 'collaboration',
    watch && 'watch',
    listening && 'listening',
  ] as const).filter((k) => k !== false);
  const marks = primary.slice(0, PRIMARY_MAX);
  const room = Math.min(DOING_MAX, MARKS_MAX - marks.length - signs.length);

  const bodyMood = role?.body.mood ?? 'normal';
  const mood: MoodKey =
    thinking ? 'thinking'
    : run.work || role?.state === 'background' ? 'busy'
    : activity === 'sleep' ? 'asleep'
    : BODY_MOODS.has(bodyMood) ? (bodyMood as MoodKey)
    : 'normal';
  return { mood, doing: going.slice(0, room), folded: going.slice(room), primary: marks, signs };
}
