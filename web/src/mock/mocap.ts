// Mock endpoints for the mocap add-on (`agent/agentd/mocap/settings.py` and `routes.py`).
import type { MocapHealth, MocapSource } from '../pages/settings/api';
import { ok } from './respond';
import type { MockRoute } from './types';

let settings: Omit<MocapSource, 'token_set'> = { engine: 'auto', anime_style: true, include_hands: true, include_face: true };
let token = '';
const pub = (): MocapSource => ({ ...settings, token_set: token !== '' });

const health = (): MocapHealth => ({
  ok: true,
  configured: true,
  service_backend: settings.engine === 'gemx_fah' ? 'gemx_fah' : 'instant',
  available_backends: ['instant', 'gemx_fah'],
  device: 'coreml',
  weights_ready: true,
  face_ready: true,
  busy: false,
  ...pub(),
});

export const routes: MockRoute[] = [
  { method: 'GET', path: '/mocap/settings', handler: () => ok(pub()) },
  { method: 'GET', path: '/mocap/health', handler: () => ok(health()) },
  {
    method: 'PUT',
    path: '/mocap/settings',
    handler: ({ body }) => {
      const { token: typed = token, ...sent } = body as Partial<typeof settings> & { token?: string };
      token = typed;
      settings = { ...settings, ...sent };
      return ok(pub());
    },
  },
];
