import { useQuery, type QueryClient, type UseQueryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import { reread } from './queryClient';
import type { WireDiagState } from '../domain/wire';

/** The one cache entry for `GET /diag/state`: settings, the overview's 应用 tab and the diag page read it. */
export const DIAG_STATE_KEY = ['diag', 'state'] as const;

export const readDiagState = () => get<WireDiagState>('/diag/state');

export function useDiagState<T = WireDiagState>(opts: Omit<UseQueryOptions<WireDiagState, Error, T, typeof DIAG_STATE_KEY>, 'queryKey' | 'queryFn'> = {}) {
  return useQuery({ ...opts, queryKey: DIAG_STATE_KEY, queryFn: readDiagState });
}

/** Its `context` block alone, for a page that reads it again and again. Its key lies under the whole's, so what drops or rereads that one does the same here. */
export function useDiagContext<T>(opts: Pick<UseQueryOptions<WireDiagState['context'], Error, T>, 'enabled' | 'refetchInterval' | 'select'>) {
  return useQuery({ ...opts, queryKey: [...DIAG_STATE_KEY, 'context'], queryFn: () => get<Pick<WireDiagState, 'context'>>('/diag/state?block=context').then((s) => s.context) });
}

/** A diag stream item: `state`, the whole entry, replaces it; `blocks` holds the blocks that changed. */
export function pushDiagState(qc: QueryClient, event: 'state' | 'blocks', data: string) {
  // feed.py Feed.publish adds the stream's `seq` beside the blocks; every other key is a block.
  const { seq: _seq, ...pushed } = JSON.parse(data) as WireDiagState & { seq?: number };
  const held = qc.getQueryState<WireDiagState>(DIAG_STATE_KEY);
  // A read still on its way may be older than these blocks and newer than the others: it is made again.
  if (event === 'blocks' && (!held?.data || held.fetchStatus === 'fetching')) {
    void reread(qc, { queryKey: DIAG_STATE_KEY });
  } else {
    void qc.cancelQueries({ queryKey: DIAG_STATE_KEY });
    qc.setQueryData<WireDiagState>(DIAG_STATE_KEY, { ...held?.data, ...pushed });
  }
  return pushed;
}
