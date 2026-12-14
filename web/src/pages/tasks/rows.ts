// List rows of the three tabs: what each row says, its end shape and its corner tag, from the task view and the schedules.
import { formatClock, formatDuration, type Approval, type Question, type Task } from '../../domain';
import type { Schedule } from '../../domain/schedules';
import i18next from '../../i18n';
import type { BoardCard } from './board';
import { pendingOf, type TasksView } from './model';
import { dayText, triggerText } from './schedules';

/** End shape: tracking ring (running), yellow ring (waiting for you), hatch (queued, paused, stopped), forbid (failed), check (done). */
export type Shape = 'trk' | 'trkY' | 'hatch' | 'forbid' | 'ok';

export interface ListRow {
  id: string;
  title: string;
  /** State word, first on the second line. */
  state: string;
  /** The rest of the second line, joined by │. */
  sub: string[];
  /** The step it is on, drawn as the game's 1/4 count box. */
  progress?: { n: number; total: number };
  shape: Shape;
  src: 'role' | 'code' | 'sched';
  /** Big faded glyph on the right: the role's first character or the coding tool. */
  who: string;
  /** Corner tag: approval countdown, version under review, a proposal. */
  tag?: { tone: 'y' | 'w'; text: string; clock?: number; icon?: 'clock' | 'chat' };
  /** Other `sel` values that pick this row: the open items it holds, and for an external session's item its `ext:` task. */
  keys?: string[];
}

export interface RowGroup {
  key: string;
  title: string;
  note?: string;
  rows: ListRow[];
}

const toolWho = (t: Partial<Pick<Task, 'agent' | 'target'>>) => (/codex/i.test(`${t.agent ?? ''} ${t.target ?? ''}`) ? 'CDX' : 'CC');
/** The step a task is on out of its total; null without a plan. */
const progressOf = (t: Task) => {
  const total = t.steps_total || t.steps.length;
  return total ? { n: Math.min(t.steps_done + 1, total), total } : null;
};
const dirOf = (t: Task) => (t.cwd ?? '').split(/[\\/]/).filter(Boolean).pop() ?? null;

/** An open approval or question no listed task holds (an external session's, or one whose task is not live) is a row of its own. */
function itemRow(p: Approval | Question, view: TasksView, who: string): ListRow {
  const session = p.kind === 'approval' ? view.sessions.find((s) => s.id === p.session_id || s.id === p.display_session) : undefined;
  const asks = p.kind === 'approval' || p.interaction_kind === 'approval';
  return {
    id: p.id,
    title: p.title,
    state: i18next.t(asks ? 'common:status.awaitingApproval' : 'common:status.awaitingAnswer'),
    sub: [p.source],
    shape: 'trkY',
    src: p.kind === 'approval' ? 'code' : 'role',
    who: p.kind === 'approval' ? (p.agent === 'claude' || p.agent === 'codex' ? toolWho({ agent: p.agent }) : '') : who,
    ...(p.seconds_left != null ? { tag: { tone: 'y' as const, text: '', clock: p.seconds_left, icon: 'clock' as const } } : {}),
    ...(session?.kind === 'ext' && session.task_id ? { keys: [session.task_id] } : {}),
  };
}

/** 进行中: the cards still live, waiting ones in 要你处理, then the open items none of them holds; an external session's own row stays with 智能体会话. */
export function runGroups(view: TasksView, cards: readonly BoardCard[], who: string, now: number): RowGroup[] {
  const wait: ListRow[] = [];
  const run: ListRow[] = [];
  const held = new Set<string>();
  for (const c of cards) {
    const t = c.taskId ? view.tasks.find((x) => x.id === c.taskId) : undefined;
    if (!t || t.source === 'ext' || c.status === 'done' || c.status === 'err') continue;
    const code = t.source === 'code';
    const queued = t.status === 'queued';
    const open = pendingOf(view, t.id).filter((p) => !p.resolved);
    for (const p of open) held.add(p.id);
    const approval = open.find((p): p is Approval | Question => p.kind === 'approval' || (p.kind === 'question' && p.interaction_kind === 'approval'));
    const review = open.find((p) => p.kind === 'review');
    const left = approval?.seconds_left ?? null;
    const progress = queued || code ? null : progressOf(t);
    const sub = queued
      ? [i18next.t('tasks:rows.queuedSub')]
      : code
        ? [c.tool === 'codex' ? 'Codex' : 'Claude Code', dirOf(t)].filter((x): x is string => !!x)
        : [t.started_at != null ? formatDuration(now - t.started_at) : null].filter((x): x is string => !!x);
    const row: ListRow = {
      id: t.id,
      title: t.title,
      state: queued ? i18next.t('tasks:rows.queued') : c.stateText,
      sub,
      shape: c.status === 'wait' ? 'trkY' : queued ? 'hatch' : 'trk',
      src: code ? 'code' : 'role',
      who: code ? toolWho(t) : who,
      ...(progress ? { progress } : {}),
      ...(left != null ? { tag: { tone: 'y' as const, text: '', clock: left, icon: 'clock' as const } } : review && t.delivery ? { tag: { tone: 'w' as const, text: i18next.t('tasks:rows.reviewTag', { version: t.delivery.version }) } } : {}),
      ...(open.length ? { keys: open.map((p) => p.id) } : {}),
    };
    (c.status === 'wait' ? wait : run).push(row);
  }
  for (const p of view.pending) if (p.kind !== 'review' && !p.resolved && !held.has(p.id)) wait.push(itemRow(p, view, who));
  return [
    ...(wait.length ? [{ key: 'wait', title: i18next.t('common:status.pending'), rows: wait }] : []),
    ...(run.length ? [{ key: 'run', title: i18next.t('common:status.running'), note: i18next.t('tasks:rows.runNote'), rows: run }] : []),
  ];
}

/** Ended tasks the page lists under 已完成: done, failed and stopped. */
export function endedTasks(view: TasksView): Task[] {
  const end = (t: Task) => t.ended_at ?? t.updated_at;
  return view.tasks.filter((t) => t.source !== 'ext' && ['done', 'failed', 'stopped'].includes(view.effective[t.id] ?? '')).sort((a, b) => end(b) - end(a));
}

/** 已接受、完成、出错、已驳回、已停止… and its shape. */
export function endState(t: Task, view: TasksView): { done: boolean; text: string; shape: Shape; err: boolean } {
  const eff = view.effective[t.id];
  if (eff === 'failed') {
    const text = i18next.t(t.status === 'rejected' ? 'tasks:rows.end.rejected' : t.status === 'denied' ? 'tasks:rows.end.denied' : 'tasks:rows.end.failed');
    return { done: false, text, shape: 'forbid', err: true };
  }
  if (eff === 'stopped') {
    const text = i18next.t(t.status === 'interrupted' ? 'tasks:rows.end.interrupted' : t.status === 'expired' ? 'tasks:rows.end.expired' : 'common:status.stopped');
    return { done: false, text, shape: 'hatch', err: false };
  }
  return { done: true, text: i18next.t(t.status === 'accepted' ? 'tasks:rows.end.accepted' : 'common:status.completed'), shape: 'ok', err: false };
}

const dayKey = (ms: number, now: number) => dayText(ms, now).replace(/ \d\d:\d\d$/, '');

/** 已完成 by end day, newest first; `q` filters title and result text. */
export function doneGroups(tasks: readonly Task[], view: TasksView, who: string, now: number): RowGroup[] {
  const groups: RowGroup[] = [];
  for (const t of tasks) {
    const at = t.ended_at ?? t.updated_at;
    const key = dayKey(at, now);
    const s = endState(t, view);
    const files = t.delivery?.artifacts.length ?? 0;
    const row: ListRow = {
      id: t.id,
      title: t.title,
      state: s.text,
      sub: [t.source === 'role' ? i18next.t('tasks:rows.roleTask') : (t.agent ?? i18next.t('tasks:rows.codeSession')), formatClock(at), ...(files ? [i18next.t('tasks:rows.outputs', { count: files })] : [])],
      shape: s.shape,
      src: t.source === 'code' ? 'code' : 'role',
      who: t.source === 'code' ? toolWho(t) : who,
    };
    const g = groups.find((x) => x.key === key);
    if (g) g.rows.push(row);
    else groups.push({ key, title: key, rows: [row] });
  }
  return groups;
}

export const matches = (t: Task, q: string) => !q || t.title.includes(q) || (t.summary ?? '').includes(q);

/** 她提议的 (proposals not yet on), 开着, 暂停. */
export function schedGroups(list: readonly Schedule[], now: number): RowGroup[] {
  const proposal = (s: Schedule) => s.created_from === 'agent_proposal' && s.accepted_at == null;
  const row = (s: Schedule): ListRow => ({
    id: s.schedule_id,
    title: s.title,
    state: i18next.t(s.last_error ? 'tasks:rows.sched.lastFailed' : proposal(s) ? 'tasks:rows.sched.proposal' : s.enabled ? 'tasks:rows.sched.on' : 'common:status.paused'),
    sub: [
      triggerText(s.trigger),
      ...(s.enabled
        ? [s.next_run_at != null ? i18next.t('tasks:rows.sched.next', { when: dayText(s.next_run_at, now) }) : i18next.t(s.trigger.kind === 'session_done' ? 'tasks:rows.sched.afterSession' : 'tasks:rows.sched.nextNone')]
        : []),
    ],
    shape: s.last_error ? 'forbid' : s.enabled ? 'trk' : 'hatch',
    src: 'sched',
    who: '',
    ...(proposal(s) ? { tag: { tone: 'y' as const, text: i18next.t('common:status.pending'), icon: 'chat' as const } } : {}),
  });
  const groups: RowGroup[] = [
    { key: 'proposal', title: i18next.t('tasks:rows.sched.proposal'), rows: list.filter(proposal).map(row) },
    { key: 'on', title: i18next.t('tasks:rows.sched.on'), rows: list.filter((s) => s.enabled).map(row) },
    { key: 'off', title: i18next.t('common:status.paused'), rows: list.filter((s) => !s.enabled && !proposal(s)).map(row) },
  ];
  return groups.filter((g) => g.rows.length > 0);
}
