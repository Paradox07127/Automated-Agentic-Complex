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

function timeOf(d: EditDraft): TimedPayload {
  const project = d.project.trim();
  return d.trig === 'session_done' ? { event: { kind: d.trig, every: true, ...(d.target && { agent: d.target }), ...(project && { project }) } }
    : d.trig === 'days' ? { clock: d.at, days: d.weekdays }
    : d.trig === 'once' ? { at: onceAt(d) / 1000 }
    : {};
}

const workOf = (d: EditDraft): TimedPayload =>
  d.does === 'work' ? { does: d.does, instruction: d.brief.trim(), scope_id: d.scopeId, conversation_id: d.conversationId } : { does: d.does };

/**
 * What saving `d` sends. Of a stored entry only what differs from `opened`: agentd keeps the rest, which may have changed in chat since.
 * It can keep the other part of a time or of work only while the entry still has one: when `listed`, the entry as it is now, does not, all of it goes.
 */
export function payloadOf(d: EditDraft, opened: EditDraft, listed: Timed | undefined): TimedPayload {
  const changed = (part: (of: EditDraft) => TimedPayload, kept: boolean): TimedPayload => {
    const now = part(d);
    const before: Record<string, unknown> = d.id ? part(opened) : {};
    const edited = Object.entries(now).filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(before[name]));
    return edited.length > 0 && !kept ? now : Object.fromEntries(edited);
  };
  return { ...changed((of) => ({ text: of.title.trim() }), true), ...changed(workOf, listed?.does === 'work'), ...changed(timeOf, !!listed?.clock) };
}
