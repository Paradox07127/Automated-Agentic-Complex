// 今天's URL params and the L1 session summary's wire type.
import type { MemorySessionsResponse } from '../../bridge/agentd-routes.generated';

export interface TodayParams {
  sel: string | null;
  open: string | null;
  ep: string | null;
  sum: string | null;
}

export function parseTodayParams(search: string): TodayParams {
  const q = new URLSearchParams(search);
  return { sel: q.get('sel'), open: q.get('open'), ep: q.get('ep'), sum: q.get('sum') };
}

export type WireSessionSummary = MemorySessionsResponse['sessions'][number];
