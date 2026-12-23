import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSay, say } from '../src/common/desktop-say.ts';

test('a send carries one Idempotency-Key; a dropped connection is sent once more with it, two drops are agentd', async () => {
  const r = parseSay({ text: 'x', attachWindow: false, noMemory: false });
  const keys: string[] = [];
  let tries = 0;
  const flaky = async (_m: string, _p: string, _j: unknown, headers: Record<string, string>) => {
    keys.push(headers['Idempotency-Key']!);
    tries += 1;
    if (tries === 1) throw new Error('socket hang up');
    return { status: 202, body: JSON.stringify({ line_id: 'l1' }) };
  };
  assert.deepEqual(await say(r, flaky, () => {}), { ok: true, line: 'l1' });
  assert.equal(keys.length, 2);
  assert.match(keys[0]!, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(keys[1], keys[0]);
  keys.length = 0;
  const down = async (_m: string, _p: string, _j: unknown, headers: Record<string, string>) => {
    keys.push(headers['Idempotency-Key']!);
    throw new Error('ECONNREFUSED');
  };
  assert.deepEqual(await say(r, down, () => {}), { ok: false, reason: 'agentd' });
  assert.equal(keys.length, 2, 'one retry, not more');
  assert.equal(keys[1], keys[0]);
});

test('a line the user marked 不记住 tells agentd not to store it', async () => {
  const sent: unknown[] = [];
  await say(parseSay({ text: 'x', attachWindow: false, noMemory: true }),
    async (_m, _p, body) => { sent.push(body); return { status: 202, body: '{"line_id":"l1"}' }; }, () => {});
  assert.deepEqual(sent, [{ text: 'x', source: 'text', no_memory: true }]);
});
