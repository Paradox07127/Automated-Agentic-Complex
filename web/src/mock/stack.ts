// agentd's `GET /stack` with no card, so a page shows only the cards it is given.
import { NOW } from './fixtures';
import { ok } from './respond';
import type { MockRoute } from './types';

export const routes: MockRoute[] = [
  { method: 'GET', path: '/stack', handler: () => ok({ cards: [], history: [], pending_count: 0, notes: [], now: NOW }) },
  { method: 'POST', path: '/stack/cards/:card_id/collapse', handler: () => ok({ ok: true }) },
];
