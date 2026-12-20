// agentd's `/feed` `looks` events carried out (src/main/commands/looks.ts) against a fake AvatarLooks and link that
// record what they were asked: the menu's own calls in order, then one receipt to `POST /avatar/looks/receipts`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModValues } from '../src/common/looks.ts';
import { looksCommands } from '../src/main/commands/looks.ts';
import { ActionFailure } from '../src/main/renderer/link.ts';
import { until } from './wait.ts';

function setup(f: { character?: string | null; fail?: string } = {}) {
  const calls: string[] = [], posted: [string, unknown][] = [], log: string[] = [];
  const link = { currentCharacter: f.character === undefined ? 'pelica' : f.character, currentAppearance: 'default' as string | null };
  const stored: Record<string, ModValues> = { mod_a: { coat: 0, color: 2 } };
  const looks = {
    setAppearance: async (id: string) => {
      calls.push(`setAppearance ${id}`);
      if (f.fail === 'appearance') throw new ActionFailure('failed', '角色没有连上，或者正在换外观');
      link.currentAppearance = id;
    },
    setLayers: async (change: { hide: string[]; show: string[] }) => { calls.push(`setLayers ${JSON.stringify(change)}`); },
    saveModSettings: async (character: string, appearance: string, values: ModValues) => {
      calls.push(`saveModSettings ${character} ${appearance} ${JSON.stringify(values)}`);
      stored[appearance] = values;
      return { req: 1, character, appearance, values, adjusted: [] };
    },
    modSettings: () => stored,
  };
  const feed = looksCommands({ looks, link, log: (line) => log.push(line),
    post: async (path, body) => { posted.push([path, body]); return { status: 200 }; } });
  const send = (data: unknown) => feed({ event: 'looks', id: '1', data: JSON.stringify(data) });
  return { calls, posted, log, feed, send };
}

const RID = '0123456789abcdef';

test('the first failure stops the change and the receipt carries its reason', async () => {
  const s = setup({ fail: 'appearance' });
  s.send({ seq: 5, request_id: RID, character: 'pelica', appearance: 'mod_a', layers: { hide: ['cape'], show: [] } });
  assert.ok(await until(2, () => s.posted.length === 1));
  assert.deepEqual(s.calls, ['setAppearance mod_a']);
  assert.deepEqual(s.posted, [['/avatar/looks/receipts',
    { request_id: RID, ok: false, reason: '角色没有连上，或者正在换外观', appearance: 'default', values: {} }]]);
});

test('an event checked against another character than the one shown calls nothing and says character_changed', async () => {
  const s = setup({ character: 'chen' });
  s.send({ seq: 6, request_id: RID, character: 'pelica', appearance: 'mod_a', mod_settings: { appearance: 'mod_a', values: { coat: 1 } } });
  assert.ok(await until(2, () => s.posted.length === 1));
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.posted, [['/avatar/looks/receipts',
    { request_id: RID, ok: false, reason: 'character_changed', appearance: 'default', values: {} }]]);
});
