import { QueryClient } from '@tanstack/react-query';

/**
 * The app's QueryClient. A failed read shows at once; agentdUp.ts reads it again when agentd turns running.
 * networkMode 'always': every call goes to agentd on this computer; the default pauses them all while the network is down.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, networkMode: 'always' }, mutations: { networkMode: 'always' } } });
}
