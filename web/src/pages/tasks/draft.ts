// The editor's draft of a reminder or of work set for later.
import type { Timed } from '../../domain/timed';
import i18next from '../../i18n';
import { nextRun, type TimedPayload } from './timed';

export interface EditDraft {
  /** The entry being edited; null for a new one. */
  id: string | null;
  does: Timed['does'];
  title: string;
  brief: string;
  scopeId: string | null;
  conversationId: string | null;
  /** `kept`: the event it waits for, set in chat, which the editor has no fields for. */
  trig: 'once' | 'days' | 'session_done' | 'kept';
  /** YYYY-MM-DD, of `once`. */
  date: string;
  at: string;
  weekdays: number[];
  /** Its moment as stored (s), of `once`: while it is unchanged it may be over. */
  was: number | null;
  target: 'claude' | 'codex' | null;
  project: string;
}

const NEW_DRAFT: EditDraft = {
  id: null,
  does: 'work',
  title: '',
  brief: '',
  scopeId: null,
  conversationId: null,
  trig: 'days',
  date: '',
  at: '18:30',
  weekdays: [1, 2, 3, 4, 5],
  was: null,
  target: null,
  project: '',
};

const pad = (n: number) => String(n).padStart(2, '0');
const dateOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The day the clock time `at` comes next. */
export const nextDate = (at: string, now: number) => dateOf(new Date(nextRun(at, [1, 2, 3, 4, 5, 6, 7], now)!));

export const newDraft = (does: Timed['does'], now: number): EditDraft => ({ ...NEW_DRAFT, does, ...(does === 'tell' && { trig: 'once', date: nextDate(NEW_DRAFT.at, now) }) });

/** The moment (ms) `once` is set for; NaN without a date. */
export const onceAt = (d: EditDraft): number => new Date(`${d.date}T${d.at}`).getTime();

function onceOf(at: number): Partial<EditDraft> {
  const d = new Date(at * 1000);
  return { trig: 'once', date: dateOf(d), at: `${pad(d.getHours())}:${pad(d.getMinutes())}`, was: at };
}

/** Whether `once` is still the moment it was read with, whose seconds the fields do not show. */
const unmoved = (d: EditDraft) => d.was !== null && onceAt(d) === Math.floor(d.was / 60) * 60_000;

export function draftOf(e: Timed): EditDraft {
  const { clock, days, event } = e;
  const waits = event?.kind === 'session_done' && event.every && !event.session_id ? event : null;
  return {
    ...NEW_DRAFT,
    id: e.id,
    does: e.does,
    title: e.text,
    brief: e.instruction ?? '',
    scopeId: e.scope_id,
    conversationId: e.conversation_id,
    ...(clock && days ? { trig: 'days', at: clock, weekdays: days }
      : waits ? { trig: 'session_done', target: waits.agent ?? null, project: waits.project ?? '' }
      : e.at !== null && !event ? onceOf(e.at)
      : { trig: 'kept' }),
  };
}

/** Why the draft cannot be saved yet; null when it can. */
export const problemOf = (d: EditDraft, now: number): string | null =>
  !d.title.trim() ? i18next.t('tasks:draft.noTitle')
    : d.does === 'work' && !d.brief.trim() ? i18next.t('tasks:draft.noBrief')
    : d.trig === 'once' && !unmoved(d) && !(onceAt(d) > now) ? i18next.t('tasks:draft.timePassed')
    : null;

function timeOf(d: EditDraft): Pick<TimedPayload, 'at' | 'clock' | 'days' | 'event'> {
  const project = d.project.trim();
  return d.trig === 'session_done' ? { event: { kind: d.trig, every: true, ...(d.target && { agent: d.target }), ...(project && { project }) } }
    : d.trig === 'days' ? { clock: d.at, days: d.weekdays }
    : d.trig === 'once' ? { at: onceAt(d) / 1000 }
    : {};
}

/**
 * What saving `d` sends. Of a stored entry's time only what differs from `opened`: agentd keeps the rest, which may have changed in chat since.
 * It can keep the days or the clock time only while the entry still has them: when `listed`, the entry as it is now, repeats no more, both go.
 */
export function payloadOf(d: EditDraft, opened: EditDraft, listed: Timed | undefined): TimedPayload {
  const before: Record<string, unknown> = d.id ? timeOf(opened) : {};
  const time = timeOf(d);
  const edited = Object.entries(time).filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(before[name]));
  return {
    does: d.does,
    text: d.title.trim(),
    ...(edited.length > 0 && !listed?.clock ? time : Object.fromEntries(edited)),
    ...(d.does === 'work' && { instruction: d.brief.trim(), scope_id: d.scopeId, conversation_id: d.conversationId }),
  };
}
