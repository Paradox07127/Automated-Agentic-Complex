// Mock endpoints for the mocap add-on (`agent/agentd/mocap/settings.py` and `routes.py`).
import type { MocapHealthResponse } from '../bridge/agentd-routes.generated';
import type { MocapSource } from '../pages/settings/api';
import { ok, tokenSettings } from './respond';
import type { MockRoute } from './types';

const settings: Omit<MocapSource, 'token_set' | 'token_elsewhere'> = { include_hands: true, include_face: true };
const source = tokenSettings('/mocap/settings', settings);

const health = (): MocapHealthResponse => ({
  ok: true,
  configured: true,
  device: 'coreml',
  busy: false,
  ...source.read(),
});

export const routes: MockRoute[] = [...source.routes, { method: 'GET', path: '/mocap/health', handler: () => ok(health()) }];
