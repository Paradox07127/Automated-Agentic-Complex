// The schedule editor's draft.
import type { Schedule, ScheduleTrigger } from '../../domain/schedules';
import i18next from '../../i18n';
import type { SchedulePayload } from './schedules';

export interface EditDraft {
  /** The schedule being edited; null for a new one. */
  scheduleId: string | null;
  title: string;
  brief: string;
  scopeId: string | null;
  conversationId: string | null;
  trig: ScheduleTrigger['kind'];
  at: string;
  weekdays: number[];
  weekday: number;
  target: 'claude' | 'codex' | null;
  project: string;
}

export const NEW_DRAFT: EditDraft = {
  scheduleId: null,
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

export function draftFromSchedule(s: Schedule): EditDraft {
  const t = s.trigger;
  return {
    scheduleId: s.schedule_id,
    title: s.title,
    brief: s.instruction,
    scopeId: s.scope_id,
    conversationId: s.conversation_id,
    trig: t.kind,
    at: t.kind === 'session_done' ? NEW_DRAFT.at : t.at,
    weekdays: t.kind === 'daily' ? [...t.weekdays] : NEW_DRAFT.weekdays,
    weekday: t.kind === 'weekly' ? t.weekday : NEW_DRAFT.weekday,
    target: t.kind === 'session_done' ? t.target : null,
    project: t.kind === 'session_done' ? (t.project ?? '') : '',
  };
}

/** Why the draft cannot be saved yet; null when it can. */
export const problemOf = (d: EditDraft): string | null =>
  !d.title.trim() ? i18next.t('tasks:draft.noTitle') : !d.brief.trim() ? i18next.t('tasks:draft.noBrief') : null;

export const triggerOf = (d: EditDraft): ScheduleTrigger =>
  d.trig === 'session_done' ? { kind: d.trig, target: d.target, project: d.project.trim() || null }
  : d.trig === 'weekly' ? { kind: d.trig, at: d.at, weekday: d.weekday }
  : { kind: d.trig, at: d.at, weekdays: d.weekdays };

export const schedulePayload = (d: EditDraft): SchedulePayload => ({ title: d.title.trim(), instruction: d.brief.trim(), trigger: triggerOf(d), scope_id: d.scopeId, conversation_id: d.conversationId });
