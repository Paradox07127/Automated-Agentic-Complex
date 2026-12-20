// The mouse-down source over the helper's `input.watch` (src/main/attention/mouse-downs.ts), on a fake helper.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HelperAnswer } from '../src/common/push-to-talk.ts';
import { MouseDowns } from '../src/main/attention/mouse-downs.ts';

function setup(answer: HelperAnswer = { ok: true, result: { watching: true } }) {
  const requests: [string, Record<string, unknown>][] = [];
  const logs: string[] = [];
  let cursor = { x: 10, y: 20 }, now = 5;
  const downs = new MouseDowns({
    helper: { request: async (op, params = {}) => { requests.push([op, params]); return answer; } },
    cursor: () => cursor, now: () => now, log: (line) => logs.push(line),
  });
  return { downs, requests, logs, move: (p: { x: number; y: number }, t: number) => { cursor = p; now = t; } };
}

test('mouse downs: buttonsDown holds from `mouse_down` to `mouse_up` once the helper has sent a `mouse_up`; not before, nor after the helper goes', async () => {
  const t = setup();
  const seen: unknown[] = [];
  t.downs.on((at, ts) => seen.push([at, ts]));
  t.downs.helper(true);
  await new Promise((r) => setImmediate(r));
  t.downs.event('input.activity', { kind: 'mouse_down' });
  assert.equal(t.downs.buttonsDown, false, 'a helper that sends no `mouse_up` leaves a press a press');
  t.downs.event('input.activity', { kind: 'mouse_up' });
  assert.equal(t.downs.buttonsDown, false);
  t.downs.event('input.activity', { kind: 'mouse_down' });
  assert.equal(t.downs.buttonsDown, true);
  t.downs.event('input.activity', { kind: 'key' });
  assert.equal(t.downs.buttonsDown, true);
  t.downs.event('input.activity', { kind: 'mouse_up' });
  assert.equal(t.downs.buttonsDown, false);
  assert.equal(seen.length, 2, 'a release is not a press');
  t.downs.event('input.activity', { kind: 'mouse_down' });
  t.downs.helper(false);
  assert.equal(t.downs.buttonsDown, false, 'the helper went');
  t.downs.helper(true);
  t.downs.event('input.activity', { kind: 'mouse_down' });
  assert.equal(t.downs.buttonsDown, false, 'the new helper has sent no `mouse_up` yet');
});
