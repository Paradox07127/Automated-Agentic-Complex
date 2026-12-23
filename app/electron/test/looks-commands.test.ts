import assert from 'node:assert/strict';
import { test } from 'node:test';
import { looksCommands } from '../src/main/commands/looks.ts';
import { until } from './wait.ts';

test('her own change of outfit stops at the first failure, and one meant for another character changes nothing, as one without a character; the receipt says which', async () => {
  const calls: string[] = [], logged: string[] = [], posted: Record<string, unknown>[] = [];
  const link = { currentCharacter: 'pelica', currentAppearance: 'default' };
  const looks = { setAppearance: async (id: string) => { calls.push(id); throw new Error('no link'); }, setLayers: async () => { calls.push('layers'); },
    modSettings: () => ({}) } as unknown as Parameters<typeof looksCommands>[0]['looks'];
  const feed = looksCommands({ looks, link, log: (line) => logged.push(line),
    post: async (_path, body) => { posted.push(body as Record<string, unknown>); return { status: 200 }; } });
  for (const character of ['pelica', 'chen', undefined]) {
    feed({ event: 'looks', id: '1', data: JSON.stringify({ seq: 5, request_id: '0123456789abcdef', character, added_later: 1, appearance: 'mod_a', layers: { hide: ['cape'], show: [] } }) });
  }
  assert.ok(await until(2, () => posted.length === 3));
  assert.deepEqual([calls, posted.map((p) => [p.ok, p.reason])], [['mod_a'], [[false, 'no link'], [false, 'character_changed'], [false, 'unreadable']]]);
  assert.ok(logged.includes('FEED looks unreadable'));
});
