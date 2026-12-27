// The shell's error.jsonl and agentd's agentd-error.jsonl (`logs.errors`), by the service each record belongs to.
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import type { ErrorRecordRow } from '../../bridge/logs';
import { failureEntry } from '../../domain/errorText';
import { DAY } from '../../domain/units';
import { formatClock, pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { rowOfError, type RowId } from './coverage';

export interface ErrorGroup {
  row: RowId;
  total: number;
  /** Newest first. */
  records: ErrorRecordRow[];
}

/** The service that failed last comes first. */
function errorsByRow(records: readonly ErrorRecordRow[]): ErrorGroup[] {
  const by = new Map<RowId, ErrorGroup>();
  for (const r of [...records].sort((a, b) => b.at - a.at)) {
    const row = rowOfError(r);
    const g = by.get(row);
    if (g) {
      g.total += r.count;
      g.records.push(r);
    } else by.set(row, { row, total: r.count, records: [r] });
  }
  return [...by.values()];
}

/** The failures of the last 24 hours; a warning of the table is none. */
export const recentErrors = (records: readonly ErrorRecordRow[], now: number): number =>
  records.reduce((n, r) => (r.at > now - DAY && failureEntry(r.code)?.severity !== 'warning' ? n + r.count : n), 0);

export function useErrors() {
  const q = useQuery({ queryKey: ['diag', 'errors'], queryFn: () => getBridge().logs.errors() });
  const groups = useMemo(() => q.data && errorsByRow(q.data.records), [q.data]);
  return { q, groups };
}

/** The time alone today, with its date on another day. */
export function when(at: number, now: number): string {
  const d = new Date(at);
  return d.toDateString() === new Date(now).toDateString() ? formatClock(at) : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${formatClock(at)}`;
}
