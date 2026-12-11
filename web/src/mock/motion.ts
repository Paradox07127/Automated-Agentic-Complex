// The motion source switch and her motion library in agentd's shapes (agent/agentd/motion/settings.py, routes.py); the demo
// starts on the `game` backend with six motions, none under `demo=motion-empty`.
import type { MotionSource } from '../pages/settings/api';
import { hashParam, NOW } from './fixtures';
import type { MockResponse, MockRoute } from './types';

const ok = (body: unknown): MockResponse => ({ status: 200, body });
const bad = (error: string): MockResponse => ({ status: 400, body: { error } });
const unknown: MockResponse = { status: 404, body: { error: 'unknown_motion' } };

const SAVED: { backend: MotionSource['backend']; token: string; ambient: boolean } = { backend: 'game', token: '', ambient: false };

const pub = (): MotionSource => ({ backend: SAVED.backend, token_set: SAVED.token !== '', ambient: SAVED.ambient });

/** agentd's LIBRARY_KEPT. */
const KEPT_MAX = 200;
/** agentd's recent_limit: the not-kept motions it holds. */
const RECENT_MAX = 10;
const NOW_S = NOW / 1000;
const LONG = 'A girl slowly raises her right hand, waves three times in front of her chest, turns half around, looks back with a smile, ' +
  'clasps her hands behind her back, rocks on her toes twice, then shades her eyes and gazes into the distance before she sits down.';

const LIBRARY = [
  { id: 'gm-00000000000000a6', prompt: 'A girl waves happily with her right hand', source: 'chat', length_s: 2.5, created: NOW_S - 60, plays: 1, kept: false },
  { id: 'gm-00000000000000a5', prompt: LONG.slice(0, 200), source: 'try', length_s: 6, created: NOW_S - 600, plays: 0, kept: false },
  { id: 'gm-00000000000000a4', prompt: 'She stretches both arms over her head and yawns', source: 'ambient', length_s: 3.2, created: NOW_S - 4000, plays: 2, kept: true },
  { id: 'gm-00000000000000a3', prompt: 'A girl bows politely', source: 'chat', length_s: 1.8, created: NOW_S - 9000, plays: 5, kept: true },
  { id: 'gm-00000000000000a2', prompt: 'She hums and sways side to side', source: 'ambient', length_s: 4, created: NOW_S - 20000, plays: 0, kept: false },
  { id: 'gm-00000000000000a1', prompt: '开心地挥手，再转一圈', source: 'try', length_s: 4, created: NOW_S - 50000, plays: 3, kept: false },
];

const empty = () => hashParam('demo') === 'motion-empty';
const find = (id: string | undefined) => (empty() ? undefined : LIBRARY.find((m) => m.id === id));

export const routes: MockRoute[] = [
  { method: 'GET', path: '/motion/settings', handler: () => ok(pub()) },
  {
    method: 'PUT',
    path: '/motion/settings',
    handler: ({ body }) => {
      const b = (body != null && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      if (!('backend' in b) || Object.keys(b).some((k) => !['backend', 'token', 'ambient'].includes(k))) return bad('invalid_payload');
      if (b.backend !== 'game' && b.backend !== 'generated') return bad('invalid_backend');
      if ('token' in b && (typeof b.token !== 'string' || b.token.length > 4096)) return bad('invalid_token');
      if ('ambient' in b && typeof b.ambient !== 'boolean') return bad('invalid_payload');
      Object.assign(SAVED, { backend: b.backend }, typeof b.token === 'string' ? { token: b.token } : {}, typeof b.ambient === 'boolean' ? { ambient: b.ambient } : {});
      return ok(pub());
    },
  },
  { method: 'GET', path: '/motions/library', handler: () => ok({ motions: empty() ? [] : LIBRARY.map((m) => ({ ...m })), recent_limit: RECENT_MAX }) },
  {
    method: 'PUT',
    path: '/motions/library/:id',
    handler: ({ params, body }) => {
      const m = find(params.id);
      if (!m) return unknown;
      const b = (body != null && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      if (Object.keys(b).join() !== 'kept' || typeof b.kept !== 'boolean') return bad('invalid_payload');
      if (b.kept && !m.kept && LIBRARY.filter((r) => r.kept).length >= KEPT_MAX) return { status: 409, body: { error: 'library_full' } };
      m.kept = b.kept;
      return ok({ ...m });
    },
  },
  {
    method: 'DELETE',
    path: '/motions/library/:id',
    handler: ({ params }) => {
      const m = find(params.id);
      if (!m) return unknown;
      LIBRARY.splice(LIBRARY.indexOf(m), 1);
      return { status: 204, body: null };
    },
  },
  {
    method: 'POST',
    path: '/motions/library/:id/play',
    handler: ({ params }) => {
      const m = find(params.id);
      if (!m) return unknown;
      m.plays += 1;
      return ok({ accepted: true });
    },
  },
];
