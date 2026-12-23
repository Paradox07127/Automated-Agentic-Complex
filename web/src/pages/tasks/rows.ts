// List rows of the three tabs: what each row says, its end shape and its corner tag, from the task view and the schedules.
import { AGENT_NAME, formatDuration, type Approval, type PendingItem, type Question, type Task } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import type { Schedule } from '../../domain/schedules';
import i18next from '../../i18n';
import { isAsk, isEnded, pendingOf, type TasksView } from './model';
import { dayName, dayText, isProposal, triggerText } from './schedules';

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
  /** Corner tag: an approval's seconds left, or a proposal's 待处理. */
  tag?: number | 'proposal' | null;
  /** Other `sel` values that pick this row: the open items it holds, and for an external session's item its `ext:` task. */
  keys?: string[];
}

export interface RowGroup {
  key: string;
  title: string;
  rows: ListRow[];
}

/** What a row says it waits on, the first of these it has open. */
const WAITS = ['approval', 'review', 'question'] as const;
const waitKind = (p: PendingItem) => (isAsk(p) ? 'approval' : p.kind);

/** An open approval or question no listed task holds (an external session's, or one whose task is not live) is a row of its own. */
function itemRow(p: Approval | Question, view: TasksView): ListRow {
  const session = p.kind === 'approval' ? view.sessions.find((s) => s.id === p.session_id || s.id === p.display_session) : undefined;
  return {
    id: p.id,
    title: p.title,
    state: i18next.t(isAsk(p) ? 'tasks:board.wait.approval' : 'tasks:board.wait.question'),
    // An approval names the agent asking; where it runs is in its detail.
    sub: [p.kind === 'approval' ? (AGENT_NAME[p.agent] ?? p.agent) : p.source],
    shape: 'trkY',
    category: 'yours',
    src: p.kind === 'approval' ? 'code' : 'role',
    tag: p.seconds_left,
    ...(session?.kind === 'ext' && session.task_id ? { keys: [session.task_id] } : {}),
  };
}

/** 进行中: live tasks, waiting ones in 要你处理, then the open items none of them holds; running ones first, then thinking, then idle, newest first in each. An external session's own row stays with 智能体会话. */
export function runGroups(view: TasksView, now: number): RowGroup[] {
  const held = new Set<string>();
  const rows = view.tasks
    .filter((t) => t.source !== 'ext' && !isEnded(view, t.id))
    .map((t) => {
      const eff = view.effective[t.id];
      const waiting = eff === 'waiting';
      const idle = eff === 'idle';
      const queued = t.status === 'queued';
      const code = t.source === 'code';
      const run = view.activeRuns[t.id];
      const session = view.sessions.find((s) => s.task_id === t.id);
      const thinking = run?.state === 'thinking' || session?.state === 'thinking';
      const open = pendingOf(view, t.id);
      for (const p of open) held.add(p.id);
      const wait = WAITS.find((k) => open.some((p) => waitKind(p) === k));
      const row: ListRow = {
        id: t.id,
        title: t.title,
        state: queued ? i18next.t('tasks:rows.queued')
          : waiting ? i18next.t(wait ? `tasks:board.wait.${wait}` : 'common:status.pending')
          : idle ? i18next.t('tasks:board.idleFor', { time: formatDuration(now - (session?.since ?? t.updated_at)) })
          : thinking ? i18next.t('common:status.thinking')
          : run?.tool ? i18next.t('tasks:board.toolRunning', { tool: run.tool })
          : i18next.t('common:status.inProgress'),
        sub: queued ? [i18next.t('tasks:rows.queuedSub')]
          : code ? [/codex/i.test(`${t.target ?? ''} ${t.agent ?? ''}`) ? 'Codex' : 'Claude Code']
          : t.started_at != null ? [formatDuration(now - t.started_at)] : [],
        shape: waiting ? 'trkY' : queued || idle ? 'hatch' : 'trk',
        category: waiting ? 'yours' : idle ? 'none' : 'doing',
        src: code ? 'code' : 'role',
        tag: open.find(isAsk)?.seconds_left,
        keys: open.map((p) => p.id),
      };
      return { row, waiting, rank: waiting ? 0 : idle ? 2 : thinking ? 1 : 0, first: t.started_at ?? t.created_at };
    })
    .sort((a, b) => a.rank - b.rank || b.first - a.first);
  const wait = [
    ...rows.filter((r) => r.waiting).map((r) => r.row),
    ...view.pending.flatMap((p) => (p.kind !== 'review' && !held.has(p.id) ? [itemRow(p, view)] : [])),
  ];
  const run = rows.filter((r) => !r.waiting).map((r) => r.row);
  return [
    { key: 'wait', title: i18next.t('tasks:rows.groups.wait'), rows: wait },
    { key: 'run', title: i18next.t('tasks:rows.groups.run'), rows: run },
  ].filter((g) => g.rows.length > 0);
}

/** Ended tasks the page lists under 已完成: done, failed and stopped; newest end first. */
export function endedTasks(view: TasksView): Task[] {
  const end = (t: Task) => t.ended_at ?? t.updated_at;
  return view.tasks.filter((t) => t.source !== 'ext' && isEnded(view, t.id)).sort((a, b) => end(b) - end(a));
}

/** 已接受、完成、出错、已驳回、已停止… and its shape. */
export function endState(t: Task, view: TasksView): { text: string; shape: Shape } {
  switch (view.effective[t.id]) {
    case 'failed':
      return { text: i18next.t(t.status === 'rejected' ? 'tasks:rows.end.rejected' : t.status === 'denied' ? 'tasks:rows.end.denied' : 'tasks:rows.end.failed'), shape: 'forbid' };
    case 'stopped':
      return { text: i18next.t(t.status === 'interrupted' ? 'tasks:rows.end.interrupted' : t.status === 'expired' ? 'tasks:rows.end.expired' : 'common:status.stopped'), shape: 'hatch' };
    default:
      return { text: i18next.t(t.status === 'accepted' ? 'tasks:rows.end.accepted' : 'common:status.completed'), shape: 'ok' };
  }
}

/** `tasks`, newest end first, by end day. */
export function doneGroups(tasks: readonly Task[], view: TasksView, now: number): RowGroup[] {
  const groups: RowGroup[] = [];
  for (const t of tasks) {
    const at = t.ended_at ?? t.updated_at;
    const day = dayName(at, now);
    const { text, shape } = endState(t, view);
    const files = t.delivery?.artifacts.length;
    if (groups.at(-1)?.key !== day) groups.push({ key: day, title: day, rows: [] });
    groups.at(-1)!.rows.push({
      id: t.id,
      title: t.title,
      state: text,
      sub: [t.source === 'role' ? i18next.t('tasks:rows.roleTask') : (t.agent ?? i18next.t('tasks:rows.codeSession')), formatClock(at), ...(files ? [i18next.t('tasks:rows.outputs', { count: files })] : [])],
      shape,
      category: 'none',
      src: t.source === 'code' ? 'code' : 'role',
    });
  }
  return groups;
}

export const matches = (t: Task, q: string) => !q || t.title.includes(q) || (t.summary ?? '').includes(q);

/** 她提议的 (proposals not yet on), 开着, 暂停. */
export function schedGroups(list: readonly Schedule[], now: number): RowGroup[] {
  const row = (s: Schedule): ListRow => ({
    id: s.schedule_id,
    title: s.title,
    state: i18next.t(s.last_error ? 'tasks:rows.sched.lastFailed' : isProposal(s) ? 'tasks:rows.sched.proposal' : s.enabled ? 'tasks:rows.sched.on' : 'common:status.paused'),
    sub: [
      triggerText(s.trigger),
      ...(s.enabled
        ? [s.next_run_at != null ? i18next.t('tasks:rows.sched.next', { when: dayText(s.next_run_at, now) }) : i18next.t(s.trigger.kind === 'session_done' ? 'tasks:rows.sched.afterSession' : 'tasks:rows.sched.nextNone')]
        : []),
    ],
    shape: s.last_error ? 'forbid' : s.enabled ? 'trk' : 'hatch',
    category: isProposal(s) ? 'yours' : 'timed',
    src: 'sched',
    ...(isProposal(s) ? { tag: 'proposal' } : {}),
  });
  return [
    { key: 'proposal', title: i18next.t('tasks:rows.sched.proposal'), rows: list.filter(isProposal).map(row) },
    { key: 'on', title: i18next.t('tasks:rows.sched.on'), rows: list.filter((s) => s.enabled).map(row) },
    { key: 'off', title: i18next.t('common:status.paused'), rows: list.filter((s) => !s.enabled && !isProposal(s)).map(row) },
  ].filter((g) => g.rows.length > 0);
}
