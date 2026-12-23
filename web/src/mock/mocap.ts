// Mock endpoints for the mocap add-on (`agent/agentd/mocap/settings.py` and `routes.py`).
import type { MocapHealth, MocapSource } from '../pages/settings/api';
import { ok, tokenSettings } from './respond';
import type { MockRoute } from './types';

const settings: Omit<MocapSource, 'token_set'> = { engine: 'auto', anime_style: true, include_hands: true, include_face: true };
const source = tokenSettings('/mocap/settings', settings);

const health = (): MocapHealth => ({
  ok: true,
  configured: true,
  service_backend: settings.engine === 'gemx_fah' ? 'gemx_fah' : 'instant',
  available_backends: ['instant', 'gemx_fah'],
  device: 'coreml',
  busy: false,
  ...source.read(),
});

export const routes: MockRoute[] = [...source.routes, { method: 'GET', path: '/mocap/health', handler: () => ok(health()) }];
