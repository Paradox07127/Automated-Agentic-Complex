import { QueryClient, type QueryFilters } from '@tanstack/react-query';

/**
 * The app's QueryClient. A failed read shows at once; agentdUp.ts reads it again when agentd turns running.
 * networkMode 'always': every call goes to agentd on this computer; the default pauses them all while the network is down.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, networkMode: 'always' }, mutations: { networkMode: 'always' } } });
}

/** Reads what `filters` match again. A read still on its way may hold the old state and an invalidation alone would join it, so it is dropped first. */
export const reread = (client: QueryClient, filters: QueryFilters): Promise<void> => client.cancelQueries(filters).then(() => client.invalidateQueries(filters));

/** The overview's role read (useOverview). */
export const OVERVIEW_ROLE: QueryFilters = { predicate: (q) => q.queryKey[0] === 'overview' && q.queryKey[2] === 'role' };
