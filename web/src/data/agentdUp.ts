import { hashKey, type QueryClient } from '@tanstack/react-query';
import type { Unsubscribe } from '../bridge/protocol';
import type { RuntimeSnapshot } from '../bridge/runtimeSnapshot';
import { CAPABILITIES_QUERY } from './capabilities';
import { ROSTER_KEY } from './roster';

export const agentdUp = (s: Pick<RuntimeSnapshot, 'agentd_connection'>) => s.agentd_connection === 'connected';

/** Re-reads every query that failed, and which features agentd runs: one that was off or not there answers now. */
export function rereadPlugins(client: QueryClient): void {
  // A read still on its way went out before the change and may yet fail; a refetch alone would join it.
  const onTheirWay = client.getQueryCache().findAll({ fetchStatus: 'fetching' });
  void client.cancelQueries({ fetchStatus: 'fetching' }).then(() =>
    client.refetchQueries({ predicate: (q) => q.state.status === 'error' || onTheirWay.includes(q) || q.queryHash === hashKey(CAPABILITIES_QUERY.queryKey) }));
}

/** rereadPlugins each time the shell connects to agentd: pages open while agentd starts or restarts, and their reads (retry off) would keep
 *  「agentd is unreachable」 until a manual 重试. */
export function refetchFailedWhenAgentdUp(client: QueryClient, onRuntime: (cb: (s: RuntimeSnapshot) => void) => Unsubscribe): Unsubscribe {
  let up = true;
  return onRuntime((s) => {
    const now = agentdUp(s);
    if (now && !up) {
      rereadPlugins(client);
      // A model settings read that succeeded may differ in the agentd that started, `has_key` among them.
      void client.invalidateQueries({ queryKey: ['settings', 'models'] });
      // Without agentd the roster has only the names.
      void client.invalidateQueries({ queryKey: ROSTER_KEY });
    }
    up = now;
  });
}
