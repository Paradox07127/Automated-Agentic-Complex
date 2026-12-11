// 陪我专注 (focus.py): no session runs in the demo.
import type { MockRoute } from './types';

export const routes: MockRoute[] = [{ method: 'GET', path: '/focus', handler: () => ({ status: 200, body: { focus: null } }) }];
