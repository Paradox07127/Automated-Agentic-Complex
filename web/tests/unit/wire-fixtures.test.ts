// @vitest-environment node
// The fake agentd answers each route with a response schema with a body that fits it (protocol/C6-agentd-api/schemas).
import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AGENTD_ROUTES } from '../../src/bridge/agentd-routes.generated';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { C1, F1 } from '../../src/mock/fixtures/ids';
import { WIRE_EPISODES } from '../../src/mock/fixtures/wire/memory';
import { problems, type Schema } from './schema';
import { mismatches } from './shape';

const FIXTURES = new URL('../../../protocol/C6-agentd-api/fixtures/', import.meta.url);
const SCHEMAS = new URL('../../../protocol/C6-agentd-api/schemas/', import.meta.url);
const schema = (name: string) => JSON.parse(readFileSync(new URL(name, SCHEMAS), 'utf8')) as Schema;
const backed = AGENTD_ROUTES.filter((r) => r.response !== undefined);
// Ids the fake data has a row for.
const PARAMS: Record<string, string> = { conversation_id: C1, task_id: 'task-hostlink', date: '2026-11-04', fact_id: F1, episode_id: String(WIRE_EPISODES[0]!.id) };
const fill = (template: string) => template.replace(/:(\w+)/g, (_, name: string) => PARAMS[name] ?? `:${name}`);
// Native reads these host-only routes itself and pushes the body to a desktop panel's event.
const PUSHED: Record<string, (b: AgenticComplexBridge) => Promise<unknown>> = {
  'GET /desktop/presence': (b) => new Promise((resolve) => b.desktop.onPresence(resolve)),
};

// The fake bridge (web/src/mock, web/src/bridge/fake) is replaced by one generated from the schema examples; until then
// these routes are listed with the status the fake answers instead. A listed route the fake answers otherwise makes its case fail.
const answer = (status: number, keys: string[]) => keys.map((key) => [key, status] as const);
const UNSERVED = new Map<string, number>([
  // the fake has no handler
  ...answer(404, [
  'DELETE /characters/:character_id/state',
  'DELETE /characters/:character_id/voice/references/:clip_id',
  'DELETE /focus',
  'DELETE /plugins/:plugin_id',
  'DELETE /schedules/:schedule_id',
  'DELETE /sessions/:session_id',
  'GET /agent/jobs/:job_id',
  'GET /agent/runs/:run_id/items',
  'GET /agent/tasks/:task_id',
  'GET /agent/tasks/:task_id/files',
  'GET /characters/:character_id/binding',
  'GET /characters/:character_id/mod-settings',
  'GET /characters/:character_id/motion-groups',
  'GET /characters/:character_id/profile',
  'GET /codex/updates',
  'GET /context/browser/policy',
  'GET /context/timeline/summaries',
  'GET /focus',
  'GET /diag/observations/:request_id',
  'GET /integration/memory',
  'GET /integration/motions',
  'GET /integration/reminders/:request_id',
  'GET /integration/timeline',
  'GET /memory/export',
  'GET /memory/runs/:run_id',
  'GET /observation/briefs/:brief_id',
  'GET /trace/export',
  'GET /trace/turns/:trace_id',
  'POST /agent/artifacts/revert',
  'POST /agent/goals',
  'POST /agent/goals/:goal_id',
  'POST /annotations/gone',
  'POST /annotations/pressed',
  'POST /avatar/looks/receipts',
  'POST /behavior/receipts',
  'POST /behavior/unit_states',
  'POST /behavior/window_scene',
  'POST /character',
  'POST /character/abort',
  'POST /character/commit',
  'POST /character/greeting',
  'POST /character/prepare',
  'POST /codex/sync',
  'POST /commitments/:commitment_id/cancel',
  'POST /commitments/:commitment_id/seen',
  'POST /components/install',
  'POST /components/remove',
  'POST /context/attention',
  'POST /context/browser',
  'POST /context/events',
  'POST /context/image',
  'POST /context/privacy/sync',
  'POST /context/text',
  'POST /context/timeline',
  'POST /desktop/inbox/unread/open',
  'POST /desktop/sessions/seen',
  'POST /feedback',
  'POST /focus',
  'POST /hook/claude',
  'POST /integration/memory',
  'POST /integration/motion',
  'POST /integration/notify',
  'POST /integration/reminders',
  'POST /integration/say',
  'POST /interaction/gift',
  'POST /interaction/tap',
  'POST /live/frame',
  'POST /live/invalidate',
  'POST /mocap/live/stop',
  'POST /motion/test',
  'POST /motions/generate',
  'POST /motions/library/:motion_id/play',
  'POST /motions/try',
  'POST /play/blackjack/receipts',
  'POST /plugins/install/:token',
  'POST /reset',
  'POST /schedules/:schedule_id/run',
  'POST /settings/changed',
  'POST /speech/cancel',
  'POST /speech/playback',
  'POST /stack/cards/:card_id/presented',
  'POST /tasks/:task_id/accept',
  'POST /tasks/:task_id/continue',
  'POST /trace/events',
  'POST /turn/cancel',
  'POST /user/coarse',
  'POST /voice/models/download',
  'PUT /agent/web-search',
  'PUT /avatar/visibility',
  'PUT /behavior/capabilities',
  'PUT /behavior/motion_prefs',
  'PUT /behavior/switches',
  'PUT /character/state/switch',
  'PUT /characters/:character_id/binding',
  'PUT /motions/library/:motion_id',
  'PUT /plugins/:plugin_id',
  'PUT /sessions/:session_id',
  ]),
  // the empty probe body breaks the request schema
  ...answer(400, [
  'DELETE /blacklist',
  'DELETE /character/state',
  'DELETE /context/items/:type',
  'DELETE /memory',
  'DELETE /memory/facts/:fact_id',
  'DELETE /observation',
  'PATCH /memory/facts/:fact_id',
  'PATCH /memory/tasks/:task_id',
  'POST /agent/deliveries/:delivery_id/opened',
  'POST /agent/deliveries/:delivery_id/presented',
  'POST /agent/interactions/:interaction_id/answer',
  'POST /agent/jobs',
  'POST /agent/runs/:run_id/cancel',
  'POST /agent/scopes',
  'POST /agent/tasks/:task_id/accept',
  'POST /blacklist',
  'POST /blacklist/mode',
  'POST /character/acp/install',
  'POST /characters/:character_id/voice/references',
  'POST /integrations/hooks/disconnect',
  'POST /memory/facts',
  'POST /memory/facts/:fact_id/confirm',
  'POST /memory/facts/:fact_id/reject',
  'POST /model/chatgpt/logout',
  'POST /model/chatgpt/select',
  'POST /model/settings',
  'POST /play/blackjack/act',
  'POST /release-mail/read',
  'POST /say',
  'POST /schedules',
  'POST /sessions',
  'POST /sessions/:session_id/messages',
  'POST /task-understanding/:item_id/correct',
  'PUT /context/activity',
  'PUT /conversations/:conversation_id',
  'PUT /memory/facts/:fact_id/locked',
  'PUT /memory/paused',
  'PUT /mocap/settings',
  'PUT /motion/settings',
  'PUT /observation/meeting',
  'PUT /observation/paused',
  'PUT /observation/quiet',
  'PUT /proactive/settings',
  'PUT /schedules/:schedule_id',
  ]),
  // the fake answers from a state the probe does not set up
  ...answer(409, [
  'DELETE /conversations/:conversation_id',
  'DELETE /voice/base',
  'POST /approvals/:request_id/decision',
  'POST /conversations',
  'POST /conversations/:conversation_id/activate',
  'POST /play/blackjack/shop',
  ]),
  ['GET /character/models', 503],
  // the route accepts work and answers 202
  ...answer(202, [
  'POST /agent/jobs/:job_id/cancel',
  'POST /tasks/:task_id/cancel',
  'POST /observation/briefs',
  'POST /voice/models/import',
  ]),
]);
// The fake answers these with a body that predates the schema.
const DRIFTED = new Set([
  'GET /agent/runs',
  'GET /agent/scopes',
  'GET /live/state',
  'GET /play/blackjack',
  'GET /sessions',
  'GET /trace/decisions',
  'POST /live/start',
  'POST /play/blackjack/start',
]);

async function body(r: (typeof backed)[number]): Promise<{ status: number; body: unknown }> {
  const pushed = PUSHED[`${r.method} ${r.path}`];
  if (pushed) return { status: 200, body: await pushed(createFakeBridge({ surface: 'stack', still: true })) };
  return createFakeBridge({ surface: 'main', still: true }).agentd.request(r.method, fill(r.templates[0] ?? r.path), r.method === 'GET' ? undefined : {});
}

describe('fake agentd bodies fit the C6 schemas', () => {
  afterAll(() => vi.unstubAllGlobals());

  it('matches the observation state when observation is not authorized', async () => {
    const fixture: unknown = JSON.parse(readFileSync(new URL('observation-state-unauthorized.json', FIXTURES), 'utf8'));
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const res = await bridge.agentd.request('GET', '/observation/state?demo=unauthorized');
    expect(res.status).toBe(200);
    expect(mismatches(fixture, res.body, [], [])).toEqual([]);
    expect(res.body).toEqual({ available: false, state: 'paused', tasks: [] });
  });

  it('pins idle state focus and presence role as well as the running schemas', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const state = await bridge.agentd.request('GET', '/state?demo=empty');
    expect(state.status).toBe(200);
    expect(problems(schema('state-idle.json'), { focus: (state.body as { focus: unknown }).focus })).toEqual([]);
    vi.stubGlobal('location', { hash: '#/?demo=empty' });
    try {
      const presence = await new Promise<unknown>((resolve) => createFakeBridge({ surface: 'stack', still: true }).desktop.onPresence(resolve));
      expect(problems(schema('desktop-presence-idle.json'), { role: (presence as { role: unknown }).role })).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(backed.map((r) => [`${r.method} ${r.templates[0]}`, r] as const))('%s', async (key, r) => {
    // Some fake routes read the shell's platform from window, which node lacks; an empty one reads as a plain browser.
    vi.stubGlobal('window', {});
    const res = await body(r);
    if (UNSERVED.has(key)) return expect(res.status).toBe(UNSERVED.get(key));
    expect(res.status).toBe(200);
    const found = problems(schema(r.response ?? ''), JSON.parse(JSON.stringify(res.body)));
    if (DRIFTED.has(key)) return expect(found).not.toEqual([]);
    expect(found).toEqual([]);
  });
});
