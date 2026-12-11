// Diag view model: /trace/turns rows → the timeline, and the labels the panels share.
import type { Turn, WireTraceTurn } from '../../domain';
import { HOUR } from '../../domain/units';
import { fromTraceTurn } from '../../domain/adapt';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';

/** `/trace/turns` limit cap (trace_store.py PAGE_MAX). */
export const TURN_LIMIT = 200;

export interface DiagTurns {
  start: number;
  end: number;
  /** One count per hour bin from `start`. */
  failures_per_hour: number[];
  /** The read hit the row limit, so older turns are missing. */
  truncated: boolean;
  /** Newest first, as agentd sends them. */
  turns: Turn[];
}

/** `/trace/turns` rows read since `start` at `end`; hourly failures and truncation are derived here. */
export function turnsView(rows: readonly WireTraceTurn[], start: number, end: number, limit = TURN_LIMIT): DiagTurns {
  const turns = rows.map(fromTraceTurn);
  const bins = Array.from({ length: Math.max(1, Math.ceil((end - start) / HOUR)) }, () => 0);
  for (const d of turns) {
    if (d.result !== 'failed') continue;
    const i = Math.min(bins.length - 1, Math.max(0, Math.floor((d.started_at - start) / HOUR)));
    bins[i] = (bins[i] ?? 0) + 1;
  }
  return { start, end, failures_per_hour: bins, truncated: rows.length >= limit, turns };
}

/** input.received sources (trace_format.py). */
const SOURCE_LABEL: Readonly<Record<string, string>> = labelTable(
  ['text', 'voice', 'proactive', 'announce', 'ritual', 'gift', 'background'] as const,
  (id) => i18next.t(`diag:source.${id}`),
);
export const sourceLabel = (source: string): string => SOURCE_LABEL[source] ?? source;

/** judge.decided `backend` (trace_format.py). */
export const JUDGE_BACKEND: Readonly<Record<string, string>> = labelTable(
  ['rules', 'haiku', 'elephant-1', 'anthropic', 'chatgpt', 'decision_router', 'character_agent'] as const,
  (id) => i18next.t(`diag:judgeBackend.${id}`),
);

/** behavior.ticked `chosen` and /diag/state body.activity (behavior.py ACTIVITIES). */
export const BEHAVIOR: Readonly<Record<string, string>> = labelTable(
  ['idle', 'relax', 'fidget', 'think', 'wait', 'react', 'yawn', 'sleep', 'fly', 'guard'] as const,
  (id) => i18next.t(`diag:activity.${id}`),
);
