// `desktop.say` (src/common/desktop-say.ts): the returns/desktop.json fixtures' shapes, `/say`'s body, and each kind of
// refusal.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSay, say } from '../src/common/desktop-say.ts';

const answering = (status: number, body: unknown) => async () => ({ status, body: JSON.stringify(body) });

test('a refusal naming the chat kernel is kernel, another is rejected, each with agentd\'s status and code; no answer is agentd', async () => {
  const r = parseSay({ text: 'x', attachWindow: false, noMemory: false });
  const lines: string[] = [];
  assert.deepEqual(await say(r, answering(503, { error: 'native_login_required', runtime: 'codex' }), (l) => lines.push(l)),
    { ok: false, reason: 'kernel', status: 503, code: 'native_login_required' });
  assert.deepEqual(await say(r, answering(503, { error: 'product_login_required', runtime: 'claude' }), () => {}),
    { ok: false, reason: 'kernel', status: 503, code: 'product_login_required' });
  assert.deepEqual(await say(r, answering(409, { error: 'switching' }), () => {}),
    { ok: false, reason: 'rejected', status: 409, code: 'switching' });
  assert.deepEqual(await say(r, answering(418, { error: 'teapot' }), () => {}),
    { ok: false, reason: 'rejected', status: 418, code: 'teapot' });
  assert.deepEqual(await say(r, async () => ({ status: 502, body: 'Bad Gateway' }), () => {}), { ok: false, reason: 'rejected', status: 502 });
  assert.deepEqual(await say(r, async () => { throw new Error('ECONNREFUSED'); }, () => {}), { ok: false, reason: 'agentd' });
  assert.deepEqual(await say(r, answering(200, { command: 'stop' }), () => {}), { ok: true });
  assert.deepEqual(lines, ['QUICKINPUT web say chars=1 attach=false no_memory=false status=503']);
});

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
  assert.deepEqual(await say(r, flaky, () => {}), { ok: true });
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

test('noMemory may be left out and then is false; any other value than a boolean is refused', () => {
  assert.equal(parseSay({ text: 'x', attachWindow: false }).noMemory, false);
  assert.equal(parseSay({ text: 'x', attachWindow: false, noMemory: true }).noMemory, true);
  assert.throws(() => parseSay({ text: 'x', attachWindow: false, noMemory: 'yes' }), /invalid_args/);
});
