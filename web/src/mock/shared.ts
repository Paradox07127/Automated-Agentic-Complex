// Endpoints more than one page calls, in agentd's shapes; registered only here. Nothing checks that a method + path is
// registered once: the dispatcher answers a second registration and never reaches the first.
import { isoWithOffset } from '../domain/units';
import { NOW, WIRE_APPROVALS, WIRE_RUNTIME, WIRE_SESSIONS, WIRE_TASK_ROWS } from './fixtures';
import { runtime } from './runtime';
import type { MockRoute } from './types';
import { obj } from './respond';

const NOW_S = NOW / 1000;
const iso = (s: number | null) => (s == null ? null : isoWithOffset(s * 1000));

export const routes: MockRoute[] = [
  { method: 'GET', path: '/health', handler: () => ({ status: 200, body: { status: 'ok', degraded: [], c6_contract: 'v1' } }) },
  { method: 'GET', path: '/approvals', handler: () => ({ status: 200, body: { approvals: WIRE_APPROVALS } }) },
  { method: 'GET', path: '/sessions', handler: () => ({ status: 200, body: { sessions: WIRE_SESSIONS } }) },
  { method: 'POST', path: '/voice/reset', handler: () => ({ status: 200, body: { tts: { provider: 'remote-ws', state: 'ready', reason: null, retry_after_s: null } } }) },
  { method: 'POST', path: '/voice/test', handler: () => ({ status: 200, body: { ok: true, first_audio_ms: 320, total_ms: 1180, reason: null } }) },
  { method: 'POST', path: '/voice/token', handler: () => ({ status: 200, body: { ok: true } }) },
  {
    method: 'PUT',
    path: '/observation/paused',
    handler: ({ body }) => {
      const m = obj(body).minutes as number;
      return { status: 200, body: { paused_until: m ? iso(NOW_S + m * 60) : null } };
    },
  },
  { method: 'PUT', path: '/observation/quiet', handler: ({ body }) => ({ status: 200, body: { quiet_until: iso(obj(body).until as number | null) } }) },
  { method: 'PUT', path: '/observation/meeting', handler: ({ body }) => ({ status: 200, body: { meeting: obj(body).on } }) },
  {
    method: 'PUT',
    path: '/character/runtime',
    handler: ({ body }) => {
      const b = obj(body);
      // integration.py configure(): the executable belongs to the kernel it was picked for; the reply is the whole public().
      const carried = 'backend' in b && b.backend !== WIRE_RUNTIME.backend ? { executable: null } : {};
      return { status: 200, body: { ...runtime(null), ...carried, ...b } };
    },
  },
  // jobs.py cancel settles only a live job; a job waiting for review answers cancelled:false.
  {
    method: 'POST',
    path: '/agent/jobs/:id/cancel',
    handler: ({ params }) => {
      const state = WIRE_TASK_ROWS.find((r) => r.job_id === params.id)?.state;
      return { status: 202, body: { job_id: params.id, cancelled: state === 'queued' || state === 'running' || state === 'interrupted' || state === 'waiting_user' } };
    },
  },
  { method: 'POST', path: '/tasks/:id/cancel', handler: ({ params }) => ({ status: 202, body: { task_id: params.id, cancellation_requested: true } }) },
];
