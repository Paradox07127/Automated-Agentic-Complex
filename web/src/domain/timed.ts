import type { TimedResponse } from '../bridge/agentd-routes.generated';
import i18next from '../i18n';

/** What comes later: she reminds the user (`does` tell) or works (`does` work). Times are unix seconds. */
export type Timed = TimedResponse['timed'][number];
export type TimedEvent = NonNullable<Timed['event']>;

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
