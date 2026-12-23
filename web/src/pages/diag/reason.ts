import { readReasonText } from '../../domain/errorText';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';

const REASONS: Readonly<Record<string, string>> = labelTable(['unknown_trace', 'no_trace', 'no_memory'] as const, (id) =>
  i18next.t(`diag:readReason.${id}`),
);

/** One short reason for a failed read; only `offline` means agentd is gone. */
export const reasonOf = (e: unknown): string => readReasonText(e, REASONS);
