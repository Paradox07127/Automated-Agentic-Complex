// @vitest-environment node
// The fake agentd answers each route with a response schema with a body that fits it (protocol/C6-agentd-api/schemas).
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { AGENTD_ROUTES } from '../../src/bridge/agentd-routes.generated';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { C1, F1 } from '../../src/mock/fixtures/ids';
import { problems, type Schema } from './schema';
import { mismatches } from './shape';

const FIXTURES = new URL('../../../protocol/C6-agentd-api/fixtures/', import.meta.url);
const SCHEMAS = new URL('../../../protocol/C6-agentd-api/schemas/', import.meta.url);
const schema = (name: string) => JSON.parse(readFileSync(new URL(name, SCHEMAS), 'utf8')) as Schema;
const backed = AGENTD_ROUTES.filter((r) => r.response !== undefined);
// Ids the fake data has a row for.
const PARAMS: Record<string, string> = { conversation_id: C1, task_id: 'task-hostlink', date: '2026-11-04', fact_id: F1 };
const fill = (template: string) => template.replace(/:(\w+)/g, (_, name: string) => PARAMS[name] ?? `:${name}`);
// Native reads these host-only routes itself and pushes the body to a desktop panel's event.
const PUSHED: Record<string, (b: AgenticComplexBridge) => Promise<unknown>> = {
  'GET /desktop/presence': (b) => new Promise((resolve) => b.desktop.onPresence(resolve)),
};

async function body(r: (typeof backed)[number]): Promise<unknown> {
  const pushed = PUSHED[`${r.method} ${r.path}`];
  if (pushed) return pushed(createFakeBridge({ surface: 'stack', still: true }));
  const res = await createFakeBridge({ surface: 'main', still: true }).agentd.request(r.method, fill(r.templates[0] ?? r.path), r.method === 'GET' ? undefined : {});
  expect(res.status).toBe(200);
  return res.body;
}

describe('fake agentd bodies fit the C6 schemas', () => {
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

  it.each(backed.map((r) => [`${r.method} ${r.templates[0]}`, r] as const))('%s', async (_, r) => {
    const wire: unknown = JSON.parse(JSON.stringify(await body(r)));
    expect(problems(schema(r.response ?? ''), wire)).toEqual([]);
  });
});
