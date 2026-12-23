import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { intlLocale } from '../../i18n';

let days: { locale: string; format: Intl.DateTimeFormat } | null = null;

export const dayText = (at: number): string => {
  const locale = intlLocale();
  if (days?.locale !== locale) days = { locale, format: new Intl.DateTimeFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit' }) };
  return days.format.format(at);
};

export const timeText = (at: number): string => `${dayText(at)} ${formatClock(at)}`;
