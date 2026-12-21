import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { intlLocale } from '../../i18n';

/** `2026/12/20`, in the display language's order. */
export const dayText = (at: number): string => new Date(at).toLocaleDateString(intlLocale(), { year: 'numeric', month: '2-digit', day: '2-digit' });

/** `2026/12/20 04:53`. */
export const timeText = (at: number): string => `${dayText(at)} ${formatClock(at)}`;
