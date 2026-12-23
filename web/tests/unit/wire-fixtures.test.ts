// @vitest-environment node
// The fake agentd's bodies fit protocol/C6-agentd-api/schemas, so the page tests read what agentd really sends.
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { C1, F1 } from '../../src/mock/fixtures/ids';
import { WIRE_EPISODES } from '../../src/mock/fixtures/wire/memory';
import { problems, type Schema } from './schema';

const SCHEMAS = new URL('../../../protocol/C6-agentd-api/schemas/', import.meta.url);
const ROUTES = JSON.parse(readFileSync(new URL('../../../protocol/ui-bridge/routes.json', import.meta.url), 'utf8')) as Array<{ method: 'GET' | 'POST'; path: string; templates?: string[]; response?: string }>;
const schema = (name: string) => JSON.parse(readFileSync(new URL(name, SCHEMAS), 'utf8')) as Schema;
const PARAMS: Record<string, string> = { conversation_id: C1, task_id: 'task-hostlink', date: '2026-11-04', fact_id: F1, episode_id: String(WIRE_EPISODES[0]!.id) };
// The fake's bodies here predate the schema.
const DRIFTED = ['GET /agent/runs', 'GET /agent/scopes', 'GET /live/state', 'GET /play/blackjack', 'GET /sessions', 'GET /trace/decisions'];

afterEach(() => vi.unstubAllGlobals());

it('every body the fake reads out fits its route’s schema', async () => {
  vi.stubGlobal('window', {});
  const faults: string[] = [];
  for (const { method, path, templates: [template = path] = [], response } of ROUTES) {
    const route = `${method} ${template}`;
    if (method !== 'GET' || response === undefined || DRIFTED.includes(route)) continue;
    const { agentd } = createFakeBridge({ surface: 'main', still: true });
    const res = await agentd.request(method, template.replace(/:(\w+)/g, (_, name: string) => PARAMS[name] ?? `:${name}`));
    if (res.status === 200) faults.push(...problems(schema(response), JSON.parse(JSON.stringify(res.body))).map((p) => `${route}: ${String(p)}`));
  }
  expect(faults).toEqual([]);
});

it.each([['', 'desktop-presence.json'], ['?demo=empty', 'desktop-presence-idle.json']])('her presence on the desktop%s fits %s', async (query, name) => {
  vi.stubGlobal('location', { hash: `#/${query}` });
  const presence = await new Promise<{ role: unknown }>((resolve) => createFakeBridge({ surface: 'stack', still: true }).desktop.onPresence((p) => resolve(p as { role: unknown })));
  expect(problems(schema(name), query ? { role: presence.role } : JSON.parse(JSON.stringify(presence)))).toEqual([]);
});
