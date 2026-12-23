import { localMidnight } from '../../domain';
import { DAY } from '../../domain/units';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import i18next from '../../i18n';

export interface Reminder {
  title: string;
  due_at: number;
}

export function reminderTime(due: number, now: number): string {
  const days = Math.round((localMidnight(due) - localMidnight(now)) / DAY);
  if (days === 0) return formatClock(due);
  if (days === 1) return i18next.t('overview:load.tomorrow', { time: formatClock(due) });
  const d = new Date(due);
  return `${d.getMonth() + 1}/${d.getDate()} ${formatClock(due)}`;
}

export const nextReminder = (rs: readonly Reminder[], now: number): Reminder | null =>
  rs.filter((r) => r.due_at > now).sort((a, b) => a.due_at - b.due_at)[0] ?? null;
