import type { MockModule, MockRoute } from './types';

export type { MockHandler, MockModule, MockRequest, MockResponse, MockRoute } from './types';

// Each page adds `src/mock/<id>.ts` exporting `routes`; endpoints several pages call live in `shared.ts`.
const modules = import.meta.glob<MockModule>(['./*.ts', '!./index.ts', '!./types.ts', '!./respond.ts'], { eager: true });

export const mockRoutes: MockRoute[] = Object.entries(modules)
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  .flatMap(([, m]) => m.routes ?? []);
