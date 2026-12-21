// The shell's observation state (src/common/desktop-action.ts, src/main/ops/observation.ts): agentd's `GET /state` `observation`, its `/feed`
// `observation` event, the pause through `PUT /observation/paused`, and `desktop.onState`'s `quietUntil` and `meeting`. agentd is a fake.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { BridgeFailure } from '../src/common/bridge.ts';
import { checkRequest, RouteTable } from '../src/common/routes.ts';
import { ObservationControl } from '../src/main/ops/observation.ts';
import { asObject } from '../../../protocol/ui-bridge/values.mts';

const QUIET = '2026-11-20T10:30:00.000+08:00';
const PAUSED = '2026-11-20T10:00:00.000+08:00';

function agentd(replies: Record<string, { status: number; body: unknown }>) {
  const calls: [string, string, unknown][] = [];
  return {
    calls,
    request: async (method: string, path: string, json?: unknown) => {
      calls.push([method, path, json]);
      const r = replies[`${method} ${path}`];
      if (!r) throw new Error('agentd is not running');
      return { status: r.status, body: asObject(r.body) };
    },
  };
}

test('pause puts the minutes, keeps agentd\'s paused_until, then reads /state again; an error status fails it and reads nothing', async () => {
  const a = agentd({
    'PUT /observation/paused': { status: 200, body: { paused_until: PAUSED } },
    'GET /state': { status: 200, body: { observation: { paused_until: PAUSED, meeting: false, off: false, quiet_until: null } } },
  });
  const o = new ObservationControl({ request: a.request, now: () => 0 });
  assert.equal(await o.pause(60), Date.parse(PAUSED));
  assert.deepEqual(a.calls, [['PUT', '/observation/paused', { minutes: 60 }], ['GET', '/state', undefined]]);
  assert.equal(o.state.pausedUntil, Date.parse(PAUSED));
  const unread = agentd({ 'PUT /observation/paused': { status: 200, body: { paused_until: PAUSED } }, 'GET /state': { status: 503, body: {} } });
  const kept = new ObservationControl({ request: unread.request, now: () => 0 });
  await kept.pause(60);
  assert.equal(kept.state.pausedUntil, Date.parse(PAUSED), 'the reply holds even when /state cannot be read');
  const off = agentd({ 'PUT /observation/paused': { status: 409, body: { error: 'plugin_off', plugin: 'screen_awareness' } } });
  await assert.rejects(new ObservationControl({ request: off.request, now: () => 0 }).pause(60),
    (e: unknown) => e instanceof BridgeFailure && e.code === 'failed' && e.detail === 'HTTP 409');
  assert.equal(off.calls.length, 1);
});

test('pause fails on a reply that is not an object; resume fails unconfirmed while the reply still holds a pause ahead', async () => {
  const bad = agentd({ 'PUT /observation/paused': { status: 200, body: [1] } });
  await assert.rejects(new ObservationControl({ request: bad.request, now: () => 0 }).pause(0),
    (e: unknown) => e instanceof BridgeFailure && e.code === 'failed' && e.detail === '后台服务返回的数据格式异常');
  assert.equal(bad.calls.length, 1, 'no /state read after a failure');
  const still = agentd({ 'PUT /observation/paused': { status: 200, body: { paused_until: PAUSED } }, 'GET /state': { status: 503, body: {} } });
  await assert.rejects(new ObservationControl({ request: still.request, now: () => Date.parse(PAUSED) - 60_000 }).resume(),
    (e: unknown) => e instanceof BridgeFailure && e.code === 'unconfirmed');
  assert.deepEqual(still.calls[0], ['PUT', '/observation/paused', { minutes: 0 }]);
  for (const body of [{ paused_until: null }, { paused_until: PAUSED }]) {
    const done = agentd({ 'PUT /observation/paused': { status: 200, body }, 'GET /state': { status: 503, body: {} } });
    await new ObservationControl({ request: done.request, now: () => Date.parse(PAUSED) }).resume();
  }
});

/** A fake agentd whose replies the test hands out, in any order. */
function held() {
  const out: { method: string; path: string; answer: (status: number, body: unknown) => void }[] = [];
  return {
    out,
    request: (method: string, path: string) =>
      new Promise<{ status: number; body: Record<string, unknown> | null }>((resolve) => {
        out.push({ method, path, answer: (status, body) => resolve({ status, body: asObject(body) }) });
      }),
  };
}

test('a /state read that lands after a newer read or an observation event leaves their state', async () => {
  const a = held();
  const o = new ObservationControl({ request: a.request, now: () => 0 });
  const older = o.load(), newer = o.load();
  a.out[1]!.answer(200, { observation: { meeting: true } });
  await newer;
  a.out[0]!.answer(200, { observation: { meeting: false } });
  await older;
  assert.equal(o.state.meeting, true);
  const stale = o.load();
  o.receive({ event: 'observation', id: '7', data: JSON.stringify({ seq: 7, paused_until: null, quiet_until: null, meeting: false, off: false }) });
  a.out[2]!.answer(200, { observation: { meeting: true } });
  await stale;
  assert.equal(o.state.meeting, false, 'the event agentd sent after the read went out');
});

test('an observation event, from any source, is kept at once without a request, tells changed, and tells paused while paused or in a meeting', () => {
  const a = agentd({});
  let changed = 0, paused = 0;
  const o = new ObservationControl({ request: a.request, now: () => 0, changed: () => { changed += 1; }, paused: () => { paused += 1; } });
  const event = (data: string) => o.receive({ event: 'observation', id: '1', data });
  event(JSON.stringify({ seq: 1, paused_until: QUIET, quiet_until: QUIET, meeting: true, off: false }));
  assert.deepEqual(o.state, { pausedUntil: Date.parse(QUIET), meeting: true, off: false, quietUntil: Date.parse(QUIET) });
  assert.deepEqual([changed, paused], [1, 1]);
  event(JSON.stringify({ seq: 2, paused_until: null, quiet_until: null, meeting: false, off: false }));
  assert.equal(o.quietUntil(), null);
  assert.deepEqual([changed, paused], [2, 1]);
  event('not json');
  o.receive({ event: 'inbox', id: '3', data: JSON.stringify({ meeting: true }) });
  assert.equal(o.state.meeting, false);
  assert.deepEqual([changed, a.calls.length], [2, 0]);
});

test('the settings page pauses, sets meeting and quiet, edits the blacklist and clears attention through agentd.request; the stack only meeting and quiet', () => {
  const table = new RouteTable(routes);
  const main = [['PUT', '/observation/paused', { minutes: 60 }], ['PUT', '/observation/meeting', { on: true }], ['PUT', '/observation/quiet', { until: null }],
    ['GET', '/blacklist', null], ['POST', '/blacklist', { field: 'app_names', value: '微信' }], ['DELETE', '/blacklist', { field: 'domains', value: 'bank.example' }],
    ['POST', '/blacklist/defaults', null], ['DELETE', '/attention', null], ['GET', '/state', null]] as const;
  for (const [method, path, body] of main) assert.equal(checkRequest(table, 'main', method, path, body).ok, true, `${method} ${path}`);
  for (const [method, path, ok] of [['PUT', '/observation/meeting', true], ['PUT', '/observation/quiet', true], ['PUT', '/observation/paused', false],
    ['GET', '/blacklist', false]] as const) {
    assert.equal(checkRequest(table, 'stack', method, path, null).ok, ok, `stack ${method} ${path}`);
  }
});
