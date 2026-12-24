// @vitest-environment node
// The fake agentd's bodies fit protocol/C6-agentd-api/schemas, so the page tests read what agentd really sends.
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { C1, F1 } from '../../src/mock/fixtures/ids';
import { WIRE_EPISODES, WIRE_MEMORY_RUNS } from '../../src/mock/fixtures/wire/memory';
import { WIRE_TASK_RUN_IDS, WIRE_TASK_RUNS } from '../../src/mock/fixtures/wire/runs';
import { problems, type Schema } from './schema';

const SCHEMAS = new URL('../../../protocol/C6-agentd-api/schemas/', import.meta.url);
const ROUTES = JSON.parse(readFileSync(new URL('../../../protocol/ui-bridge/routes.json', import.meta.url), 'utf8')) as Array<{ method: 'GET' | 'POST'; path: string; templates?: string[]; response?: string }>;
type Node = Record<string, unknown>;
/** agentd's infra/schema.py `load`: a `$ref` gives way to what it names, joined with the `properties` and `required` beside it. */
const resolved = (_key: string, node: unknown): unknown => {
  if (typeof node !== 'object' || node === null || !('$ref' in node)) return node;
  const { $ref, ...own } = node as Node & { $ref: string };
  const [file = '', pointer = ''] = $ref.split('#');
  const found = pointer.split('/').slice(1).reduce((n, key) => n[key] as Node, schema(file) as unknown as Node);
  return { ...found, ...own, properties: { ...(found.properties as Node), ...(own.properties as Node) }, required: [...((found.required as string[]) ?? []), ...((own.required as string[]) ?? [])] };
};
const schema = (name: string) => JSON.parse(readFileSync(new URL(name, SCHEMAS), 'utf8'), resolved) as Schema;
const PARAMS: Record<string, string> = { conversation_id: C1, task_id: 'task-hostlink', date: '2026-11-04', fact_id: F1, episode_id: String(WIRE_EPISODES[0]!.id), character_id: 'si', trace_id: 'tr7', brief_id: 'brief-060021117a99a52a5f7164e80ab20970' };
/** A path whose `:run_id` or `:task_id` names something else than above, or that needs a query. */
const PATHS: Record<string, string> = {
  '/agent/runs/:run_id/items': `/agent/runs/${WIRE_TASK_RUNS[0]!.run_id}/items`,
  '/agent/tasks/:task_id/detail': `/agent/tasks/${Object.keys(WIRE_TASK_RUN_IDS)[0]!}/detail`,
  '/memory/runs/:run_id': `/memory/runs/${WIRE_MEMORY_RUNS[0]!.run_id}`,
  '/character/models': '/character/models?kernel=codex',
};
/** Not in the fake: no page reads them over agentd. Outside programs read /integration, the shell reads /running, saves /memory/export and pushes
 *  /desktop/presence, and the others have no reader in the app's pages. */
const UNSERVED = ['/running', '/context/browser/policy', '/character/state/history', '/recognizer/model', '/memory/export', '/desktop/presence', '/summary/runs', '/trace/decisions', '/trace/events',
  '/diag/observations/:request_id', '/agent/goals', '/integration/motions', '/integration/reminders/:request_id', '/integration/memory', '/integration/timeline', '/characters', '/characters/:character_id/preview'];

afterEach(() => vi.unstubAllGlobals());

it('every body the fake reads out fits its route’s schema', async () => {
  vi.stubGlobal('window', {});
  const faults: string[] = [];
  for (const { method, path, templates: [template = path] = [], response } of ROUTES) {
    const route = `${method} ${template}`;
    if (method !== 'GET' || response === undefined || UNSERVED.includes(template)) continue;
    const { agentd } = createFakeBridge({ surface: 'main', still: true });
    const res = await agentd.request(method, (PATHS[template] ?? template).replace(/:(\w+)/g, (_, name: string) => PARAMS[name] ?? `:${name}`));
    if (res.status !== 200) faults.push(`${route}: answered ${res.status} ${JSON.stringify(res.body)}`);
    else faults.push(...problems(schema(response), JSON.parse(JSON.stringify(res.body))).map((p) => `${route}: ${String(p)}`));
  }
  expect(faults).toEqual([]);
});

it('her presence on the desktop fits its schema', async () => {
  vi.stubGlobal('location', { hash: '#/' });
  const presence = await new Promise((resolve) => createFakeBridge({ surface: 'stack', still: true }).desktop.onPresence(resolve));
  expect(problems(schema('desktop-presence.json'), JSON.parse(JSON.stringify(presence)))).toEqual([]);
});
