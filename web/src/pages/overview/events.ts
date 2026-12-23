import { topicTitle, type PendingItem } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { codeText } from '../../domain/errorText';
import { isAgentdTask, toCanonical } from '../../domain/ids';
import { secToMs } from '../../domain/units';
import type { WireBriefError } from '../../domain/wire';
import i18next, { tKey } from '../../i18n';
import type { BriefDay } from './briefDay';
import type { NavTarget } from '../../shell/nav';
import { dur } from './stats';

export type EventKind = 'her' | 'seat' | 'done' | 'err' | 'ask' | 'rem' | 'talk' | 'mem' | 'you' | 'away';

export const LANE_KINDS: ReadonlySet<EventKind> = new Set(['done', 'err', 'rem', 'talk', 'ask', 'mem']);

export interface DayEvent {
  key: string;
  /** ms */
  at: number;
  kind: EventKind;
  who: string;
  title: string;
  note: string;
  tone?: 'ask' | 'err';
  open?: NavTarget | undefined;
  /** The shell's landing name (`data-nav-target`). */
  land?: string;
}

export interface EventInput {
  day: BriefDay;
  /** Today's open requests; none on another day. */
  pending: PendingItem[];
  dev: boolean;
}

const t = (key: string, opts?: Record<string, unknown>) => tKey(`overview:events.${key}`, opts);

const selOf = (item: PendingItem) => (item.kind === 'review' ? (item.task_id ?? item.id) : item.id);

function delivered(files: string[]): string {
  if (files.length === 0) return '';
  const ext = files[0]!.split('.').pop()?.toLowerCase() ?? '';
  const kind = ['xlsx', 'xls', 'csv', 'numbers'].includes(ext) ? 'sheet' : ['md', 'txt', 'docx', 'pdf', 'pages'].includes(ext) ? 'doc' : ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) ? 'image' : 'file';
  return t(`note.delivered.${kind}`, { count: files.length });
}

const waits = (item: PendingItem) => (item.kind === 'review' ? 'review' : item.kind === 'question' && item.interaction_kind !== 'approval' ? 'answer' : 'approve');

export function reasonText(reason: string | null, dev: boolean): string {
  if (!reason) return '';
  const known = [`observe:health.error.${reason}`, `domain:errorText.verify.reason.${reason}`].find((key) => i18next.exists(key));
  const text = codeText(reason) ?? tKey(known ?? 'overview:errors.reasonUnknown');
  return dev ? `${text} │ ${reason}` : text;
}

/** An error opens its task, else its turn's steps in 开发者模式 and its record out of it; a coding session has nowhere to open. */
export function errorOpen(e: WireBriefError, dev: boolean): NavTarget | undefined {
  const turn = e.trace_id ?? e.turn_id;
  return e.task_id ? { page: 'tasks', sel: toCanonical(e.task_id) } : turn ? { page: 'diag', ...(dev && { tab: 'turns' as const }), turn } : undefined;
}

export function dayEvents({ day, pending, dev }: EventInput): DayEvent[] {
  const out: DayEvent[] = [];
  // One that waits for review shows once, as its request below.
  const reviewed = new Set(pending.flatMap((item) => (item.kind === 'review' ? [item.task_id as string] : [])));
  for (const d of day.done.filter((x) => !reviewed.has(x.id))) {
    out.push({ key: `done:${d.id}`, at: secToMs(d.at), kind: 'done', who: t('who.done'), title: d.title || tKey('overview:running.withdrawn'), note: delivered(d.files), open: isAgentdTask(d.id) ? { page: 'tasks', sel: d.id } : undefined });
  }
  for (const e of day.errors) {
    out.push({ key: `err:${e.kind}:${e.id}:${e.at}`, at: secToMs(e.at), kind: 'err', who: t(`who.err.${e.kind}`), title: e.title ?? tKey(`overview:errors.untitled.${e.kind}`), note: reasonText(e.reason, dev), tone: 'err', open: errorOpen(e, dev) });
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
  for (const c of day.talks) {
    out.push({ key: `talk:${c.id}`, at: secToMs(c.at), kind: 'talk', who: t('who.talk'), title: topicTitle(c.title), note: t('note.turns', { count: c.turns }), open: { page: 'chat', conv: c.id } });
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

export const itemLanding = (e: DayEvent) => (e.key.startsWith('ask:') ? `item-${e.key.slice('ask:'.length)}` : undefined);
