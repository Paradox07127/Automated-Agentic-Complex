// Mock endpoints for the mocap add-on (`agent/agentd/mocap/settings.py` and `routes.py`).
import type { MocapHealth, MocapSource } from '../pages/settings/api';
import type { MockResponse, MockRoute } from './types';

const ok = (body: unknown): MockResponse => ({ status: 200, body });
const bad = (error: string): MockResponse => ({ status: 400, body: { error } });

const SAVED: {
  engine: MocapSource['engine'];
  anime_style: boolean;
  include_hands: boolean;
  include_face: boolean;
  token: string;
} = {
  engine: 'auto',
  anime_style: true,
  include_hands: true,
  include_face: true,
  token: '',
};

const pub = (): MocapSource => ({
  engine: SAVED.engine,
  anime_style: SAVED.anime_style,
  include_hands: SAVED.include_hands,
  include_face: SAVED.include_face,
  token_set: SAVED.token !== '',
});

const health = (): MocapHealth => ({
  ok: true,
  configured: true,
  service_backend: SAVED.engine === 'gemx_fah' ? 'gemx_fah' : 'instant',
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
      const b = (body != null && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const allowed = ['engine', 'anime_style', 'include_hands', 'include_face', 'token'];
      if (Object.keys(b).length === 0 || Object.keys(b).some((k) => !allowed.includes(k))) return bad('invalid_payload');
      if ('engine' in b && b.engine !== 'auto' && b.engine !== 'instant' && b.engine !== 'gemx_fah') return bad('invalid_engine');
      for (const k of ['anime_style', 'include_hands', 'include_face'] as const) {
        if (k in b && typeof b[k] !== 'boolean') return bad(`invalid_${k}`);
      }
      if ('token' in b && (typeof b.token !== 'string' || b.token.length > 4096)) return bad('invalid_token');
      Object.assign(
        SAVED,
        typeof b.engine === 'string' ? { engine: b.engine as MocapSource['engine'] } : {},
        typeof b.anime_style === 'boolean' ? { anime_style: b.anime_style } : {},
        typeof b.include_hands === 'boolean' ? { include_hands: b.include_hands } : {},
        typeof b.include_face === 'boolean' ? { include_face: b.include_face } : {},
        typeof b.token === 'string' ? { token: b.token } : {},
      );
      return ok(pub());
    },
  },
];
