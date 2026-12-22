import type { MockRoute } from '../../mock/types';

// Example agentd endpoints. Each method + path is registered once across these and src/mock/*.ts; nothing checks it, and a later
// registration hides an earlier one.

export const exampleRoutes: MockRoute[] = [
  { method: 'GET', path: '/health', handler: () => ({ status: 200, body: { status: 'ok', degraded: [], c6_contract: 'v1' } }) },
];
