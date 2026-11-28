import { useQuery } from '@tanstack/react-query';
import { getBridge } from '../bridge';
import type { AgentdConnection } from '../bridge/protocol';

/** The one cache entry for `agentd.connection`: the shell's `/feed` connection; agentdUp.ts marks it offline when agentd stops. */
export const AGENTD_CONNECTION_KEY = ['agentd', 'connection'] as const;

/** While offline the shell reconnects its feed on its own, after up to 30 s of backoff; it is asked again until then. */
export const agentdConnectionQuery = (read: () => Promise<AgentdConnection>) => ({
  queryKey: AGENTD_CONNECTION_KEY,
  queryFn: read,
  retry: false,
  refetchInterval: (q: { state: { data?: AgentdConnection } }) => (q.state.data === 'offline' ? 2_000 : false),
});

export const useAgentdConnection = (enabled = true) => useQuery({ ...agentdConnectionQuery(() => getBridge().agentd.connection()), enabled });
