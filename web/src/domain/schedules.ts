import type { SchedulesResponse } from '../bridge/agentd-routes.generated';
import i18next, { intlLocale } from '../i18n';
import { formatClock } from './time';
import { secToMsOrNull } from './units';

export type ScheduleTrigger =
  | { kind: 'daily'; at: string; weekdays: number[] }
  | { kind: 'weekly'; weekday: number; at: string }
  | { kind: 'session_done'; target: 'claude' | 'codex' | null; project: string | null };

export interface Schedule {
  schedule_id: string;
  title: string;
  instruction: string;
  trigger: ScheduleTrigger;
  enabled: boolean;
  created_from: 'user' | 'agent_proposal';
  /** First enable, ms; null while it was never on, the only time a proposal waits for the user. */
  accepted_at: number | null;
  next_run_at: number | null;
  last_run_at: number | null;
  last_job_id: string | null;
  scope_id: string | null;
  conversation_id: string | null;
  last_error: string | null;
}

export type WireSchedule = Omit<SchedulesResponse['schedules'][number], 'trigger' | 'scope_id' | 'last_error' | 'accepted_at'> & {
  trigger: ScheduleTrigger;
  accepted_at: number | null;
  scope_id?: string | null;
  last_error?: string | null;
};

/** Weekday ids by ISO day number (1 = Monday). */
const WEEKDAY_ID = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

/** Each weekday with its label, read in the display language. */
export const WEEKDAYS: ReadonlyArray<{ readonly day: number; readonly label: string }> = WEEKDAY_ID.map((_, i) => ({
  day: i + 1,
  get label() {
    return weekdayLabel(i + 1);
  },
}));

export function weekdayLabel(day: number): string {
  return i18next.t(`domain:schedules.weekday.${WEEKDAY_ID[day - 1] ?? 'mon'}`);
}

export function fromSchedule(w: WireSchedule): Schedule {
  return {
    schedule_id: w.schedule_id,
    title: w.title,
    instruction: w.instruction,
    trigger: w.trigger,
    enabled: Boolean(w.enabled),
    created_from: w.created_from === 'agent_proposal' ? 'agent_proposal' : 'user',
    accepted_at: secToMsOrNull(w.accepted_at),
    next_run_at: secToMsOrNull(w.next_run_at),
    last_run_at: secToMsOrNull(w.last_run_at),
    last_job_id: w.last_job_id ?? null,
    scope_id: w.scope_id ?? null,
    conversation_id: w.conversation_id ?? null,
    last_error: w.last_error ?? null,
  };
}

export function formatScheduleTime(ms: number | null): string | null {
  if (ms == null) return null;
  const day = new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric' }).format(ms);
  return `${day} ${formatClock(ms)}`;
}
