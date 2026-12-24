import { queryOptions } from '@tanstack/react-query';
import { get } from '../bridge/agentd';
import type { CapabilitiesResponse } from '../bridge/agentd-routes.generated';

/** The one cache entry for `GET /capabilities`; every `['diag']` reread and agentd's return (agentdUp.ts) read it again. */
export const CAPABILITIES_QUERY = queryOptions({
  queryKey: ['diag', 'capabilities'],
  queryFn: () => get<CapabilitiesResponse>('/capabilities'),
  staleTime: Number.POSITIVE_INFINITY,
});
