// The editor's draft of work set for later.
import type { Timed } from '../../domain/timed';
import i18next from '../../i18n';
import type { TimedPayload } from './timed';

export interface EditDraft {
  /** The entry being edited; null for a new one. */
  id: string | null;
  title: string;
  brief: string;
  scopeId: string | null;
  conversationId: string | null;
  /** `kept`: the time it has, which the editor has no fields for (once, or an event set in chat). */
  trig: 'daily' | 'weekly' | 'session_done' | 'kept';
  at: string;
  weekdays: number[];
  weekday: number;
  target: 'claude' | 'codex' | null;
  project: string;
}

export const NEW_DRAFT: EditDraft = {
  id: null,
  title: '',
  brief: '',
  scopeId: null,
  conversationId: null,
  trig: 'daily',
  at: '18:30',
  weekdays: [1, 2, 3, 4, 5],
  weekday: 5,
  target: null,
  project: '',
};

export function draftOf(e: Timed): EditDraft {
  const { clock, days, event } = e;
  const waits = event?.kind === 'session_done' && event.every && !event.session_id ? event : null;
  return {
    ...NEW_DRAFT,
    id: e.id,
    title: e.text,
    brief: e.instruction ?? '',
    scopeId: e.scope_id,
    conversationId: e.conversation_id,
    ...(clock && days ? { at: clock, ...(days.length === 1 ? { trig: 'weekly', weekday: days[0]! } : { trig: 'daily', weekdays: days }) }
      : waits ? { trig: 'session_done', target: waits.agent ?? null, project: waits.project ?? '' }
      : { trig: 'kept' }),
  };
}

/** Why the draft cannot be saved yet; null when it can. */
export const problemOf = (d: EditDraft): string | null =>
  !d.title.trim() ? i18next.t('tasks:draft.noTitle') : !d.brief.trim() ? i18next.t('tasks:draft.noBrief') : null;

/** The weekdays the draft repeats on; none for the other kinds of time. */
export const daysOf = (d: EditDraft): number[] => (d.trig === 'daily' ? d.weekdays : d.trig === 'weekly' ? [d.weekday] : []);

export function payloadOf(d: EditDraft): TimedPayload {
  const project = d.project.trim();
  return {
    text: d.title.trim(),
    instruction: d.brief.trim(),
    ...(d.trig === 'session_done' ? { event: { kind: d.trig, every: true, ...(d.target && { agent: d.target }), ...(project && { project }) } }
      : d.trig === 'kept' ? {} : { clock: d.at, days: daysOf(d) }),
    scope_id: d.scopeId,
    conversation_id: d.conversationId,
  };
}
