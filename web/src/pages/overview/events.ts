// 这一天发生的事：任务、异常、等你处理的、提醒、对话、她开口、坐窗口顶上、新记住、暂停观察和离开电脑，按时刻排；只取记录，不经模型总结。
import type { PendingItem } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { codeText } from '../../domain/errorText';
import { toCanonical } from '../../domain/ids';
import { secToMs } from '../../domain/units';
import type { Task } from '../../domain/work';
import { tKey } from '../../i18n';
import type { BriefDay } from './briefDay';
import type { DayConv } from './loadBrief';
import type { NavTarget } from './nav';
import { dur } from './stats';

export type EventKind = 'her' | 'seat' | 'done' | 'err' | 'ask' | 'rem' | 'talk' | 'mem' | 'you' | 'away';

/** The kinds the hour chart marks on its lane. */
export const LANE_KINDS: ReadonlySet<EventKind> = new Set(['done', 'err', 'rem', 'talk', 'ask', 'mem']);

export interface DayEvent {
  key: string;
  /** ms */
  at: number;
  kind: EventKind;
  /** Who or what, before the title. */
  who: string;
  title: string;
  note: string;
  /** ask: waits on you; err: failed. */
  tone?: 'ask' | 'err';
  open?: NavTarget;
  /** The shell's landing name (`data-nav-target`). */
  land?: string;
}

export interface EventInput {
  day: BriefDay;
  /** The day's finished tasks from `/agent/snapshot`. */
  done: Task[];
  /** Today's open requests; none on another day. */
  pending: PendingItem[];
  convs: readonly DayConv[];
  /** 开发者模式: a failed turn opens its trace. */
  dev: boolean;
}

const t = (key: string, opts?: Record<string, unknown>) => tKey(`overview:events.${key}`, opts);

/** The tasks page selects the row that holds an approval or a question; a review opens its task. */
const selOf = (item: PendingItem) => (item.kind === 'review' ? (item.task_id ?? item.id) : item.id);

/** `交付 1 份表格`: the delivery's files, named by the first one's kind. */
function delivered(task: Task): string {
  const files = task.delivery && !task.delivery.redacted ? task.delivery.artifacts : [];
  if (files.length === 0) return '';
  const ext = files[0]!.name.split('.').pop()?.toLowerCase() ?? '';
  const kind = ['xlsx', 'xls', 'csv', 'numbers'].includes(ext) ? 'sheet' : ['md', 'txt', 'docx', 'pdf', 'pages'].includes(ext) ? 'doc' : ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) ? 'image' : 'file';
  return t('note.delivered', { count: files.length, kind: t(`note.fileKind.${kind}`) });
}

const waits = (item: PendingItem) => (item.kind === 'review' ? 'review' : item.kind === 'question' && item.interaction_kind !== 'approval' ? 'answer' : 'approve');

/** An error's reason in words; 开发者模式 adds the raw reason. */
export function reasonText(reason: string | null, dev: boolean): string {
  if (!reason) return '';
  const text = codeText(reason) ?? tKey('overview:errors.reasonUnknown');
  return dev ? `${text} │ ${reason}` : text;
}

export function dayEvents({ day, done, pending, convs, dev }: EventInput): DayEvent[] {
  const out: DayEvent[] = [];
  for (const task of done) {
    out.push({ key: `done:${task.id}`, at: task.updated_at, kind: 'done', who: t('who.done'), title: task.title || t('untitled'), note: delivered(task), open: { page: 'tasks', sel: task.id } });
  }
  for (const e of day.errors) {
    const trace = e.trace_id ?? e.turn_id;
    const open: NavTarget | undefined = e.task_id ? { page: 'tasks', sel: toCanonical(e.task_id) } : dev && trace ? { page: 'diag', tab: 'turns', turn: trace } : undefined;
    out.push({ key: `err:${e.kind}:${e.id}:${e.at}`, at: secToMs(e.at), kind: 'err', who: t(`who.err.${e.kind}`), title: e.title ?? tKey(`overview:errors.untitled.${e.kind}`), note: reasonText(e.reason, dev), tone: 'err', ...(open && { open }) });
  }
  pending.forEach((item, i) => {
    // A delivery waiting for review is a finished task: it reads and marks as one, only its note asks.
    const wait = waits(item);
    const review = item.kind === 'review';
    const danger = !review && !!item.dangerous;
    const note = t(`note.wait.${wait}`);
    out.push({ key: `ask:${item.id}`, at: item.since, kind: review ? 'done' : 'ask', who: t(`who.ask.${wait === 'approve' ? 'approval' : item.kind}`), title: item.title, note: danger ? `${tKey('overview:pending.danger')} · ${note}` : note, ...(danger ? { tone: 'err' as const } : !review && { tone: 'ask' as const }), open: { page: 'tasks', sel: selOf(item) }, land: i === 0 ? 'pending' : undefined });
  });
  day.reminders.forEach((r, i) => {
    out.push({ key: `rem:${r.due_at}:${i}`, at: secToMs(r.due_at), kind: 'rem', who: t('who.rem'), title: r.title, note: t(r.state === 'armed' ? 'note.ahead' : r.state === 'missed' ? 'note.missed' : 'note.reminded') });
  });
  for (const c of convs) {
    // A failed turns read or a topic whose turns were all on another day has nothing of this day to show.
    if (c.turns.length === 0) continue;
    const at = Math.min(...c.turns.map((x) => x.t0));
    out.push({ key: `talk:${c.id}`, at, kind: 'talk', who: t('who.talk'), title: c.title, note: t('note.turns', { count: c.turns.length }), open: { page: 'chat', conv: c.id } });
  }
  for (const l of day.her.lines) {
    out.push({ key: `her:${l.kind}:${l.at}`, at: secToMs(l.at), kind: 'her', who: t('who.her'), title: l.text, note: t(`note.line.${l.kind}`) });
  }
  for (const s of day.her.seats) {
    out.push({ key: `seat:${s.start}`, at: secToMs(s.start), kind: 'seat', who: t('who.her'), title: t('seat'), note: dur((s.end - s.start) / 60) });
  }
  for (const m of day.memories) {
    out.push({ key: `mem:${m.at}`, at: secToMs(m.at), kind: 'mem', who: t('who.mem'), title: m.text, note: m.pending ? t('note.confirm') : '', open: { page: 'memory', view: 'about' } });
  }
  // A meeting holds observation by itself; only a pause the user asked for is theirs to list.
  for (const q of day.focus.quiet.filter((x) => x.kind === 'pause')) {
    out.push({ key: `you:${q.kind}:${q.start}`, at: secToMs(q.start), kind: 'you', who: t('who.you'), title: t(`quiet.${q.kind}`, { time: dur((q.end - q.start) / 60) }), note: t('note.until', { time: formatClock(secToMs(q.end)) }) });
  }
  for (const [a, b] of day.focus.away) {
    out.push({ key: `away:${a}`, at: secToMs(a), kind: 'away', who: t('who.away'), title: t('away', { time: dur((b - a) / 60) }), note: '' });
  }
  out.sort((a, b) => a.at - b.at);
  const first = out.find((e) => e.kind === 'rem');
  if (first) first.land = 'reminders';
  return out;
}

/** The pending item ids, for the rows' own landings (`item-<id>`). */
export const itemLanding = (e: DayEvent) => (e.key.startsWith('ask:') ? `item-${e.key.slice('ask:'.length)}` : undefined);
