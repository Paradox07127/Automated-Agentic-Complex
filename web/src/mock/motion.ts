// The motion source switch and her motion library in agentd's shapes (agent/agentd/motion/settings.py, routes.py).
import type { MotionSource } from '../pages/settings/api';
import { NOW } from './fixtures';
import { bad, ok } from './respond';
import type { MockRoute } from './types';

const unknown = bad('unknown_motion', 404);

let settings: Pick<MotionSource, 'backend' | 'ambient' | 'parameters'> = { backend: 'game', ambient: false, parameters: {} };
let token = '';

const RANGES = { steps: { min: 1, max: 10, default: 8 }, text_weight: { min: 0, max: 5, default: 2 }, path_weight: { min: 0, max: 5, default: 2 } };

const pub = (): MotionSource => ({ ...settings, token_set: token !== '', ranges: RANGES });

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

const find = (id: string | undefined) => LIBRARY.find((m) => m.id === id);

export const routes: MockRoute[] = [
  { method: 'GET', path: '/motion/settings', handler: () => ok(pub()) },
  {
    method: 'PUT',
    path: '/motion/settings',
    handler: ({ body }) => {
      const { token: typed = token, ...sent } = body as Partial<typeof settings> & { token?: string };
      token = typed;
      settings = { ...settings, ...sent };
      return ok(pub());
    },
  },
  { method: 'GET', path: '/motions/library', handler: () => ok({ motions: LIBRARY.map((m) => ({ ...m })), recent_limit: RECENT_MAX }) },
  {
    method: 'PUT',
    path: '/motions/library/:id',
    handler: ({ params, body }) => {
      const m = find(params.id);
      if (!m) return unknown;
      m.kept = (body as { kept: boolean }).kept;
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
