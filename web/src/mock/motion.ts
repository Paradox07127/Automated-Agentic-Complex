// The motion service's settings and her motion library in agentd's shapes (agent/agentd/motion/settings.py, routes.py).
import type { MotionSource } from '../pages/settings/api';
import { NOW } from './fixtures';
import { bad, ok, tokenSettings } from './respond';
import type { MockRoute } from './types';

const unknown = bad('unknown_motion', 404);

const source: Omit<MotionSource, 'token_set' | 'token_elsewhere'> = {
  ranges: { steps: { min: 1, max: 10, default: 8 }, text_weight: { min: 0, max: 5, default: 2 }, path_weight: { min: 0, max: 5, default: 2 } },
};

/** agentd's recent_limit: the not-kept motions it holds. */
const RECENT_MAX = 10;
const NOW_S = NOW / 1000;
const LONG = 'A girl slowly raises her right hand, waves three times in front of her chest, turns half around, looks back with a smile, ' +
  'clasps her hands behind her back, rocks on her toes twice, then shades her eyes and gazes into the distance before she sits down.';

const LIBRARY: { id: string; prompt: string; title?: string; source: string; length_s: number; created: number; plays: number; kept: boolean; playable: boolean; checks?: string[] }[] = [
  { id: 'gm-00000000000000a6', prompt: 'A girl waves happily with her right hand', source: 'chat', length_s: 2.5, created: NOW_S - 60, plays: 1, kept: false, playable: true },
  { id: 'gm-00000000000000a5', prompt: LONG.slice(0, 200), source: 'try', length_s: 6, created: NOW_S - 600, plays: 0, kept: false, playable: true },
  { id: 'gm-00000000000000a4', prompt: 'She stretches both arms over her head and yawns', source: 'ambient', length_s: 3.2, created: NOW_S - 4000, plays: 2, kept: true, playable: true },
  { id: 'gm-00000000000000a3', prompt: 'A girl bows politely', source: 'chat', length_s: 1.8, created: NOW_S - 9000, plays: 5, kept: true, playable: true },
  { id: 'gm-00000000000000a2', prompt: 'She hums and sways side to side', source: 'ambient', length_s: 4, created: NOW_S - 20000, plays: 0, kept: false, playable: true },
  { id: 'gm-00000000000000a1', prompt: '开心地挥手，再转一圈', source: 'try', length_s: 4, created: NOW_S - 50000, plays: 3, kept: false, playable: true, checks: ['floor'] },
];

const listed = (m: (typeof LIBRARY)[number]) => ({ title: m.prompt, travels: false, action: null, checks: [], ...m });

const find = (id: string | undefined) => LIBRARY.find((m) => m.id === id);

export const routes: MockRoute[] = [
  ...tokenSettings('/motion/settings', source).routes,
  { method: 'GET', path: '/motions/library', handler: () => ok({ motions: LIBRARY.map(listed), recent_limit: RECENT_MAX }) },
  {
    method: 'PUT',
    path: '/motions/library/:id',
    handler: ({ params, body }) => {
      const m = find(params.id);
      if (!m) return unknown;
      Object.assign(m, body as { kept?: boolean; title?: string });
      return ok(listed(m));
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
