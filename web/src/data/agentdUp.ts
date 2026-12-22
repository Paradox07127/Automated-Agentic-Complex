import type { QueryClient } from '@tanstack/react-query';
import type { AgentdConnection, Unsubscribe } from '../bridge/protocol';
import type { RuntimeSnapshot } from '../bridge/runtimeSnapshot';
import { AGENTD_CONNECTION_KEY, agentdDown } from './agentdConnection';

/**
 * Each time agentd turns running, re-reads every query that failed. Pages open while agentd starts or restarts, and
 * their reads (retry off) would keep 「agentd is unreachable」 until a manual 重试. Out of running, the shell's
 * connection to it is offline; back in running, it is read again.
 */
export function refetchFailedWhenAgentdUp(client: QueryClient, onRuntime: (cb: (s: RuntimeSnapshot) => void) => Unsubscribe): Unsubscribe {
  let up = true;
  return onRuntime((s) => {
    const now = s.processes.agentd.state === 'running' || s.processes.agentd.state === 'external';
    if (now) agentdDown.delete(client);
    else {
      agentdDown.add(client);
      // A read still on its way would land after this and put back what it saw before agentd stopped.
      void client.cancelQueries({ queryKey: AGENTD_CONNECTION_KEY });
      client.setQueryData<AgentdConnection>(AGENTD_CONNECTION_KEY, 'offline');
    }
    if (now && !up) {
      // A read still on its way went to the agentd that stopped and may yet fail; a refetch alone would join it.
      const onTheirWay = client.getQueryCache().findAll({ fetchStatus: 'fetching' });
      void client.cancelQueries({ fetchStatus: 'fetching' }).then(() =>
        client.refetchQueries({ predicate: (q) => q.state.status === 'error' || onTheirWay.includes(q) }));
      void client.invalidateQueries({ queryKey: AGENTD_CONNECTION_KEY });
      // A model settings read that succeeded may differ in the agentd that started, `has_key` among them.
      void client.invalidateQueries({ queryKey: ['settings', 'models'] });
    }
    up = now;
  });
}
