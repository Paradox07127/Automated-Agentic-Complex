import { QueryClient } from '@tanstack/react-query';

/** The app's QueryClient. A failed read shows at once; agentdUp.ts reads it again when agentd turns running. */
export function createQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}
