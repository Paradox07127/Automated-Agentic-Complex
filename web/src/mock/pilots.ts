// The user's bots and who drives her, in agentd's shapes (api/pilots.py).
import type { PilotsResponse } from '../bridge/agentd-routes.generated';
import { obj, ok } from './respond';
import type { MockRoute } from './types';

const state: PilotsResponse = {
  driving: 'AstrBot',
  allowed: ['my-agent'],
  bots: [
    { id: 'a'.repeat(32), name: 'AstrBot', kind: 'onebot', url: 'ws://127.0.0.1:6199/ws', model: '', user_id: null, has_key: true },
    { id: 'b'.repeat(32), name: 'Hermes', kind: 'chat', url: 'http://127.0.0.1:8642/v1', model: '', user_id: null, has_key: true },
  ],
};

export const routes: MockRoute[] = [
  { method: 'GET', path: '/pilots', handler: () => ok(state) },
  { method: 'POST', path: '/pilots/take-back', handler: () => ok(Object.assign(state, { driving: null })) },
  { method: 'DELETE', path: '/pilots/allowed/:program', handler: ({ params }) => ok(Object.assign(state, { allowed: state.allowed.filter((name) => name !== params.program) })) },
  {
    method: 'POST',
    path: '/pilots/bots',
    handler: ({ body }) => {
      const { key, ...bot } = obj(body) as { key?: string } & Pick<PilotsResponse['bots'][number], 'name' | 'kind' | 'url'> & { id?: string };
      const was = state.bots.find((b) => b.id === bot.id);
      const now = { model: '', user_id: null, ...was, ...bot, id: bot.id ?? 'c'.repeat(32), has_key: key ? true : (was?.has_key ?? false) };
      return ok(Object.assign(state, { bots: was ? state.bots.map((b) => (b === was ? now : b)) : [...state.bots, now] }));
    },
  },
  { method: 'DELETE', path: '/pilots/bots/:bot_id', handler: ({ params }) => ok(Object.assign(state, { bots: state.bots.filter((b) => b.id !== params.bot_id) })) },
  {
    method: 'POST',
    path: '/pilots/bots/:bot_id/drive',
    handler: ({ params }) => {
      state.driving = state.bots.find((b) => b.id === params.bot_id)!.name;
      return ok({ accepted: true });
    },
  },
];
