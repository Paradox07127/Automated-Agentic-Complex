import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';

/** input.received sources (trace_format.py). */
const SOURCE_LABEL: Readonly<Record<string, string>> = labelTable(
  ['text', 'voice', 'proactive', 'announce', 'ritual', 'tap', 'gift', 'background'] as const,
  (id) => i18next.t(`diag:source.${id}`),
);
export const sourceLabel = (source: string): string => SOURCE_LABEL[source] ?? source;

/** judge.decided `backend` (trace_format.py). */
export const JUDGE_BACKEND: Readonly<Record<string, string>> = labelTable(
  ['rules', 'haiku', 'elephant-1', 'anthropic', 'chatgpt', 'decision_router', 'character_agent'] as const,
  (id) => i18next.t(`diag:judgeBackend.${id}`),
);
