// Reminder times worked out from the overview's reads; no drawing here.
import { localMidnight } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next from '../../i18n';
import type { Reminder } from './load';

/** Due time: HH:MM today, 明天 HH:MM, else M/D HH:MM. */
export function reminderTime(due: number, now: number): string {
  const days = Math.round((localMidnight(due) - localMidnight(now)) / 86_400_000);
  if (days === 0) return formatClock(due);
  if (days === 1) return i18next.t('overview:load.tomorrow', { time: formatClock(due) });
  const d = new Date(due);
  return `${d.getMonth() + 1}/${d.getDate()} ${formatClock(due)}`;
}

/** The next armed reminder after now. */
export const nextReminder = (rs: readonly Reminder[], now: number): Reminder | null =>
  rs.filter((r) => !r.triggered && r.due_at > now).sort((a, b) => a.due_at - b.due_at)[0] ?? null;
