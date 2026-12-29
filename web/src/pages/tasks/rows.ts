// List rows of the tabs over work and schedules: what each row says, its end shape and its corner tag, from the task view and the schedules.
import { AGENT_NAME, formatDuration, isEnded, type Approval, type Question, type Task } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import type { Timed } from '../../domain/timed';
import { toolName } from '../../data/runTools';
import i18next from '../../i18n';
import type { IconName } from '../../ui';
import { pendingOf, type TasksView } from './model';
import { dayName, dayText, timeText } from './timed';

/** End shape: tracking ring (running), yellow ring (waiting for you), hatch (queued, paused, stopped), forbid (failed), check (done). */
export type Shape = 'trk' | 'trkY' | 'hatch' | 'forbid' | 'ok';

export interface ListRow {
  id: string;
  title: string;
  /** State word, first on the second line. */
  state: string;
  /** The rest of the second line, joined by ·. */
  sub: string[];
  shape: Shape;
  /** The row's category strip: waiting on you, she is doing it, a schedule; none once it ended. */
  category: 'yours' | 'doing' | 'timed' | 'none';
  src: 'role' | 'code' | 'sched';
  /** The engine's own mark, in place of the mission one. */
  icon?: IconName | undefined;
  /** Corner tag: an approval's seconds left. */
  tag?: number | null;
  /** A file the user asked for by name was not found. */
  filesMissing?: boolean;
  /** Other `sel` values that pick this row: the open items it holds. */
  keys?: string[];
}

export interface RowGroup {
  key: string;
  title: string;
  rows: ListRow[];
}

/** What a row says it waits on, the first of these it has open. */
const WAITS = ['approval', 'question'] as const;

/** An open approval or question no listed task holds (an external session's, or one whose task is not open) is a row of its own. */
function itemRow(p: Approval | Question): ListRow {
  return {
    id: p.id,
    title: p.title,
    state: i18next.t(p.kind === 'approval' ? 'tasks:board.wait.approval' : 'tasks:board.wait.question'),
    // An approval names the agent asking; where it runs is in its detail.
    sub: [p.kind === 'approval' && !p.work ? (AGENT_NAME[p.agent] ?? p.agent) : p.source],
    shape: 'trkY',
    category: 'yours',
    src: p.kind === 'approval' && !p.work ? 'code' : 'role',
    tag: p.kind === 'approval' ? p.seconds_left : null,
  };
}

/** 进行中: open tasks, waiting ones in 要你处理, then the open items none of them holds; running ones first, then thinking, newest first in each. */
export function runGroups(view: TasksView, now: number): RowGroup[] {
  const held = new Set<string>();
  const active = view.tasks.filter((t) => !isEnded(t));
  const thinkingById = new Map<string, boolean>();
  if (active.some((t) => t.session_id !== null)) {
    for (const s of view.sessions) if (!thinkingById.has(s.id)) thinkingById.set(s.id, s.state === 'thinking');
  }
  const rows = active
    .map((t) => {
      const waiting = t.state === 'waiting';
      const queued = t.state === 'queued';
      const thinking = t.session_id !== null && thinkingById.get(t.session_id);
      const open = pendingOf(view, t);
      for (const p of open) held.add(p.id);
      const wait = WAITS.find((k) => open.some((p) => p.kind === k));
      const row: ListRow = {
        id: t.id,
        title: t.title,
        state: queued ? i18next.t('tasks:rows.queued')
          : waiting ? i18next.t(wait ? `tasks:board.wait.${wait}` : 'common:status.pending')
          : thinking ? i18next.t('common:status.thinking')
          : t.tool ? i18next.t('tasks:board.toolRunning', { tool: toolName(t.tool) })
          : i18next.t('common:status.inProgress'),
        sub: queued ? [i18next.t('tasks:rows.queuedSub')]
          : t.engine ? [AGENT_NAME[t.engine]!]
          : t.started_at != null ? [formatDuration(now - t.started_at)] : [],
        shape: waiting ? 'trkY' : queued ? 'hatch' : 'trk',
        category: waiting ? 'yours' : 'doing',
        src: t.engine ? 'code' : 'role',
        tag: open.find((p): p is Approval => p.kind === 'approval')?.seconds_left,
        keys: open.map((p) => p.id),
      };
      return { row, waiting, rank: thinking && !waiting ? 1 : 0, first: t.started_at ?? t.created_at };
    })
    .sort((a, b) => a.rank - b.rank || b.first - a.first);
  const wait: ListRow[] = [];
  const run: ListRow[] = [];
  for (const r of rows) (r.waiting ? wait : run).push(r.row);
  for (const p of view.pending) if (!held.has(p.id)) wait.push(itemRow(p));
  return [
    { key: 'wait', title: i18next.t('tasks:rows.groups.wait'), rows: wait },
    { key: 'run', title: i18next.t('tasks:rows.groups.run'), rows: run },
  ].filter((g) => g.rows.length > 0);
}

/** Ended tasks, the last ended first as `/work` orders them. */
export const endedTasks = (view: TasksView): Task[] => view.tasks.filter(isEnded);

/** Reasons a piece of work was cut off, not stopped by the user (agentd's services/jobs.py, work_list.py and taken_back.py). */
const CUT_OFF = new Set(['restart', 'process_restarted', 'shutdown', 'plugin_off', 'memory_changed', 'context_changed', 'checkpoint_missing']);

/** 完成、出错、已停止… and its shape. */
export function endState({ state, reason }: Task): { text: string; shape: Shape } {
  if (state === 'done') return { text: i18next.t('common:status.completed'), shape: 'ok' };
  if (state === 'failed') return { text: i18next.t('tasks:rows.end.failed'), shape: 'forbid' };
  const text = reason === 'denied' ? 'tasks:rows.end.denied' : reason === 'expired' ? 'tasks:rows.end.expired' : CUT_OFF.has(reason ?? '') ? 'tasks:rows.end.interrupted' : 'common:status.stopped';
  return { text: i18next.t(text), shape: 'hatch' };
}

/** `tasks`, newest end first, by end day. */
export function doneGroups(tasks: readonly Task[], now: number): RowGroup[] {
  const groups: RowGroup[] = [];
  for (const t of tasks) {
    const at = t.ended_at!;
    const day = dayName(at, now);
    const { text, shape } = endState(t);
    if (groups.at(-1)?.key !== day) groups.push({ key: day, title: day, rows: [] });
    groups.at(-1)!.rows.push({
      id: t.id,
      title: t.title,
      state: text,
      sub: [t.engine ? AGENT_NAME[t.engine]! : i18next.t('tasks:rows.roleTask'), formatClock(at), ...(t.files.length ? [i18next.t('tasks:rows.outputs', { count: t.files.length })] : [])],
      shape,
      category: 'none',
      src: t.engine ? 'code' : 'role',
      filesMissing: t.files_missing,
    });
  }
  return groups;
}

export const matches = (t: Task, q: string) => !q || t.title.includes(q) || t.summary.includes(q);

/** 开着, 暂停. */
export function schedGroups(list: readonly Timed[], now: number): RowGroup[] {
  const row = (e: Timed): ListRow => {
    const when = timeText(e);
    return {
      id: e.id,
      title: e.text,
      state: i18next.t(e.last_error ? 'tasks:rows.sched.lastFailed' : e.state === 'on' ? 'tasks:rows.sched.on' : 'common:status.paused'),
      sub: [
        ...(when ? [when] : []),
        ...(e.state === 'on' ? [e.at !== null ? i18next.t('tasks:rows.sched.next', { when: dayText(e.at * 1000, now) }) : i18next.t('tasks:rows.sched.afterSession')] : []),
      ],
      shape: e.last_error ? 'forbid' : e.state === 'on' ? 'trk' : 'hatch',
      category: 'timed',
      src: 'sched',
    };
  };
  return [
    { key: 'on', title: i18next.t('tasks:rows.sched.on'), rows: list.filter((e) => e.state === 'on').map(row) },
    { key: 'off', title: i18next.t('common:status.paused'), rows: list.filter((e) => e.state !== 'on').map(row) },
  ].filter((g) => g.rows.length > 0);
}
