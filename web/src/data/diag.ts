import { useQuery, type QueryClient, type UseQueryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { WireDiagState } from '../domain/wire';

/** The one cache entry for `GET /diag/state`: the memory page's 回顾, settings, the overview's 时间 tab and the diag page read it. */
export const DIAG_STATE_KEY = ['diag', 'state'] as const;

export const readDiagState = () => get<WireDiagState>('/diag/state');

export function useDiagState<T = WireDiagState>(opts: Omit<UseQueryOptions<WireDiagState, Error, T, typeof DIAG_STATE_KEY>, 'queryKey' | 'queryFn'> = {}) {
  return useQuery({ ...opts, queryKey: DIAG_STATE_KEY, queryFn: readDiagState });
}

/** A diag stream item: `state`, the whole entry, replaces it; `blocks` holds the blocks that changed. */
export function pushDiagState(qc: QueryClient, event: 'state' | 'blocks', data: string): void {
  // feed.py Feed.publish adds the stream's `seq` beside the blocks; every other key is a block.
  const { seq: _seq, ...pushed } = JSON.parse(data) as WireDiagState & { seq?: number };
  const held = qc.getQueryState<WireDiagState>(DIAG_STATE_KEY);
  // A read still on its way may be older than these blocks and newer than the others: it is made again.
  if (event === 'blocks' && (!held?.data || held.fetchStatus === 'fetching')) return void qc.invalidateQueries({ queryKey: DIAG_STATE_KEY });
  // A read still on its way would land after this and put back an older state.
  void qc.cancelQueries({ queryKey: DIAG_STATE_KEY });
  qc.setQueryData<WireDiagState>(DIAG_STATE_KEY, { ...held?.data, ...pushed });
}
