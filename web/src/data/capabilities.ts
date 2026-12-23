import { queryOptions, useQuery } from '@tanstack/react-query';
import { AgentdCallError, get } from '../bridge/agentd';
import type { CapabilitiesResponse } from '../bridge/agentd-routes.generated';
import { failureText } from '../domain/errorText';
import { useAgentdConnection } from './runtimeSnapshot';

/** The one cache entry for `GET /capabilities`; every `['diag']` reread and agentd's return (agentdUp.ts) read it again. */
export const CAPABILITIES_QUERY = queryOptions({
  queryKey: ['diag', 'capabilities'],
  queryFn: () => get<CapabilitiesResponse>('/capabilities'),
  staleTime: Number.POSITIVE_INFINITY,
});

/** Why the last read failed while agentd ran, with a retry. An `offline` one is read again as soon as agentd is back. */
export function useCapabilitiesFailure(): { reason: string; retry: () => void } | null {
  const { error, refetch } = useQuery(CAPABILITIES_QUERY);
  const up = useAgentdConnection() === 'connected';
  const e = error instanceof AgentdCallError ? error : null;
  return up && error && e?.code !== 'offline' ? { reason: failureText(e ?? { status: 0 }).text, retry: () => void refetch() } : null;
}
