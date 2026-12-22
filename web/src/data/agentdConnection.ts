import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import type { AgentdConnection } from '../bridge/protocol';

/** The one cache entry for `agentd.connection`: the shell's `/feed` connection; agentdUp.ts marks it offline when agentd stops. */
export const AGENTD_CONNECTION_KEY = ['agentd', 'connection'] as const;

/** Clients whose agentd is out of running (agentdUp.ts): no feed connects then, and agentd turning running reads the entry again. */
export const agentdDown = new WeakSet<QueryClient>();

/** While offline the shell reconnects its feed on its own, after up to 30 s of backoff; it is asked again until then. */
export const agentdConnectionQuery = (read: () => Promise<AgentdConnection>, client: QueryClient) => ({
  queryKey: AGENTD_CONNECTION_KEY,
  queryFn: read,
  refetchInterval: (q: { state: { data?: AgentdConnection } }) => (q.state.data === 'offline' && !agentdDown.has(client) ? 2_000 : false),
});

export function useAgentdConnection(enabled = true) {
  const client = useQueryClient();
  return useQuery({ ...agentdConnectionQuery(() => getBridge().agentd.connection(), client), enabled });
}
