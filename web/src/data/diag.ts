import { useQuery, type QueryClient, type UseQueryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { WireDiagState } from '../domain/wire';

/** The one cache entry for `GET /diag/state`: observe, pipeline, settings, the overview's 时间 tab and the diag page read it. */
export const DIAG_STATE_KEY = ['diag', 'state'] as const;

export const readDiagState = () => get<WireDiagState>('/diag/state');

export function useDiagState<T = WireDiagState>(opts: Omit<UseQueryOptions<WireDiagState, Error, T, typeof DIAG_STATE_KEY>, 'queryKey' | 'queryFn'> = {}) {
  return useQuery({ ...opts, queryKey: DIAG_STATE_KEY, queryFn: readDiagState });
}

/** A diag stream `state` item replaces the entry; throws on data that is not JSON. */
export function pushDiagState(qc: QueryClient, data: string): void {
  // feed.py Feed.publish adds the stream's `seq` beside the blocks; every other key is a block.
  const { seq: _seq, ...state } = JSON.parse(data) as WireDiagState & { seq?: number };
  // A read still on its way would land after this and put back an older state.
  void qc.cancelQueries({ queryKey: DIAG_STATE_KEY });
  qc.setQueryData<WireDiagState>(DIAG_STATE_KEY, state);
}
