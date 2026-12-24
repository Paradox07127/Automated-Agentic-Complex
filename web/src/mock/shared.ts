// Endpoints more than one page calls, in agentd's shapes; registered only here. Nothing checks that a method + path is
// registered once: the dispatcher answers a second registration and never reaches the first.
import { isoWithOffset } from '../domain/units';
import { WIRE_APPROVALS, WIRE_SESSIONS } from './fixtures';
import { putRuntime } from './runtime';
import { hashQuery } from '../ui/pageQuery';
import type { MockRoute } from './types';
import { obj } from './respond';

const iso = (s: number | null) => (s == null ? null : isoWithOffset(s * 1000));

export const routes: MockRoute[] = [
  { method: 'GET', path: '/health', handler: () => ({ status: 200, body: { status: 'ok', degraded: [], c6_contract: 'v1' } }) },
  { method: 'GET', path: '/approvals', handler: () => ({ status: 200, body: { approvals: WIRE_APPROVALS } }) },
  { method: 'GET', path: '/sessions', handler: () => ({ status: 200, body: { sessions: WIRE_SESSIONS } }) },
  { method: 'POST', path: '/voice/reset', handler: () => ({ status: 200, body: { tts: { provider: 'gsv-api', state: 'ready', reason: null } } }) },
  { method: 'POST', path: '/voice/test', handler: () => ({ status: 200, body: { ok: true, first_audio_ms: 320, total_ms: 1180, reason: null } }) },
  { method: 'POST', path: '/voice/token', handler: () => ({ status: 200, body: { ok: true } }) },
  {
    method: 'PUT',
    path: '/observation/quiet',
    handler: ({ body }) => {
      const { on, until } = obj(body) as { on: boolean; until?: number };
      return { status: 200, body: { quiet: on, quiet_until: iso(until ?? null) } };
    },
  },
  {
    method: 'PUT',
    path: '/character/runtime',
    handler: ({ body }) => ({ status: 200, body: putRuntime(hashQuery().get('demo'), obj(body)) }),
  },
];
