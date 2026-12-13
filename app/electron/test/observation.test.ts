// The shell's observation state (src/common/desktop-action.ts, src/main/ops/observation.ts): agentd's `GET /state` `observation`, quiet set through `PUT /observation/quiet`,
// the pause through `PUT /observation/paused`, and `desktop.onState`'s `quietUntil` and `meeting`. agentd is a fake.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { BridgeFailure } from '../src/common/bridge.ts';
import { activeQuietUntil, observationState } from '../src/common/desktop-action.ts';
import { checkRequest, RouteTable } from '../src/common/routes.ts';
import { ObservationControl } from '../src/main/ops/observation.ts';

const QUIET = '2026-11-20T10:30:00.000+08:00';
const PAUSED = '2026-11-20T10:00:00.000+08:00';

test('observation of a /state body: ISO times with or without fractional seconds, absent keys as off; none without an object', () => {
  assert.deepEqual(observationState({ observation: { paused_until: PAUSED, meeting: true, off: false, quiet_until: QUIET } }),
    { pausedUntil: Date.parse(PAUSED), meeting: true, off: false, quietUntil: Date.parse(QUIET) });
  assert.deepEqual(observationState({ observation: {} }), { pausedUntil: null, meeting: false, off: false, quietUntil: null });
  assert.deepEqual(observationState({ observation: { quiet_until: '2026-11-20T10:30:00+08:00', paused_until: 7, meeting: 'yes' } }),
    { pausedUntil: null, meeting: false, off: false, quietUntil: Date.parse('2026-11-20T10:30:00+08:00') });
  assert.deepEqual(observationState({ observation: { quiet_until: 'not-a-timestamp' } }),
    { pausedUntil: null, meeting: false, off: false, quietUntil: null });
  assert.equal(observationState({ epoch: 1 }), null);
  assert.equal(observationState({ observation: [] }), null);
  assert.equal(observationState(null), null);
});

test('quiet counts only until its end', () => {
  const at = Date.parse(QUIET);
  const s = { pausedUntil: null, meeting: true, off: false, quietUntil: at };
  assert.equal(activeQuietUntil(s, at - 1), at);
  assert.equal(activeQuietUntil(s, at), null);
  assert.equal(activeQuietUntil({ ...s, quietUntil: null }, 0), null);
});

function agentd(replies: Record<string, { status: number; body: unknown }>) {
  const calls: [string, string, unknown][] = [];
  return {
    calls,
    request: async (method: string, path: string, json?: unknown) => {
      calls.push([method, path, json]);
      const r = replies[`${method} ${path}`];
      if (!r) throw new Error('agentd is not running');
      return { status: r.status, body: typeof r.body === 'string' ? r.body : JSON.stringify(r.body) };
    },
  };
}

test('load reads GET /state; a failed read leaves the state as it was', async () => {
  const a = agentd({ 'GET /state': { status: 200, body: { observation: { paused_until: null, meeting: false, off: false, quiet_until: QUIET } } } });
  const o = new ObservationControl({ request: a.request, now: () => Date.parse(QUIET) - 60_000 });
  assert.equal(o.quietUntil(), null);
  await o.load();
  assert.equal(o.quietUntil(), Date.parse(QUIET));
  for (const reply of [{ status: 503, body: { error: 'starting' } }, { status: 200, body: 'not json' }, { status: 200, body: { epoch: 1 } }]) {
    let first = true;
    const b = agentd({ 'GET /state': reply });
    const kept = new ObservationControl({ request: (m, p, j) => (first ? a.request(m, p, j) : b.request(m, p, j)), now: () => 0 });
    await kept.load();
    first = false;
    await kept.load();
    assert.equal(kept.state.quietUntil, Date.parse(QUIET), JSON.stringify(reply));
  }
  const down = new ObservationControl({ request: agentd({}).request, now: () => 0 });
  await down.load();
  assert.deepEqual(down.state, { pausedUntil: null, meeting: false, off: false, quietUntil: null });
});

test('setQuiet puts the end in epoch seconds or null, keeps agentd\'s quiet_until, then reads /state again', async () => {
  const a = agentd({
    'PUT /observation/quiet': { status: 200, body: { quiet_until: QUIET } },
    'GET /state': { status: 200, body: { observation: { paused_until: PAUSED, meeting: true, off: false, quiet_until: QUIET } } },
  });
  const o = new ObservationControl({ request: a.request, now: () => 0 });
  await o.setQuiet(1_800_000_000);
  assert.deepEqual(a.calls, [['PUT', '/observation/quiet', { until: 1_800_000_000 }], ['GET', '/state', undefined]]);
  assert.deepEqual(o.state, { pausedUntil: Date.parse(PAUSED), meeting: true, off: false, quietUntil: Date.parse(QUIET) });
  const end = agentd({ 'PUT /observation/quiet': { status: 200, body: { quiet_until: null } }, 'GET /state': { status: 503, body: {} } });
  const e = new ObservationControl({ request: end.request, now: () => 0 });
  e.state.quietUntil = Date.parse(QUIET);
  await e.setQuiet(null);
  assert.deepEqual(end.calls[0], ['PUT', '/observation/quiet', { until: null }]);
  assert.equal(e.state.quietUntil, null, 'the reply ends it even when /state cannot be read');
});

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
  const bad = agentd({ 'PUT /observation/paused': { status: 200, body: '[1]' } });
  await assert.rejects(new ObservationControl({ request: bad.request, now: () => 0 }).pause(0),
    (e: unknown) => e instanceof BridgeFailure && e.code === 'failed' && e.detail === '后台的回包不是对象');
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

test('an end that passes while another is still ahead waits for that one too, though the /state read then fails', async () => {
  const quiet = Date.parse(QUIET), paused = Date.parse(PAUSED);
  let now = paused - 60_000;
  const timers: { ms: number; fn: () => void; on: boolean }[] = [];
  const o = new ObservationControl({
    request: agentd({ 'GET /state': { status: 503, body: {} } }).request, now: () => now,
    after: (ms, fn) => {
      const t = { ms, fn, on: true };
      timers.push(t);
      return () => { t.on = false; };
    },
  });
  await o.wrote('/observation/quiet', { quiet_until: QUIET });
  await o.wrote('/observation/paused', { paused_until: PAUSED });
  assert.deepEqual(timers.filter((t) => t.on).map((t) => t.ms), [60_000]);
  now = paused;
  const fired = timers.find((t) => t.on)!;
  fired.on = false;
  fired.fn();
  await o.load();
  assert.deepEqual(timers.filter((t) => t.on).map((t) => t.ms), [quiet - paused]);
});

/** A fake agentd whose replies the test hands out, in any order. */
function held() {
  const out: { method: string; path: string; answer: (status: number, body: unknown) => void }[] = [];
  return {
    out,
    request: (method: string, path: string) =>
      new Promise<{ status: number; body: string }>((resolve) => {
        out.push({ method, path, answer: (status, body) => resolve({ status, body: JSON.stringify(body) }) });
      }),
  };
}
const settle = () => new Promise((r) => setImmediate(r));

test('a /state read that lands after a newer read or a write leaves their state', async () => {
  const a = held();
  const o = new ObservationControl({ request: a.request, now: () => 0 });
  const older = o.load(), newer = o.load();
  a.out[1]!.answer(200, { observation: { meeting: true } });
  await newer;
  a.out[0]!.answer(200, { observation: { meeting: false } });
  await older;
  assert.equal(o.state.meeting, true);
  const stale = o.load();
  const wrote = o.wrote('/observation/meeting', { meeting: false });
  a.out[2]!.answer(200, { observation: { meeting: true } });
  await stale;
  assert.equal(o.state.meeting, false, 'the write agentd took after the read went out');
  a.out[3]!.answer(200, { observation: { meeting: false } });
  await wrote;
});

test('a page\'s write agentd took is kept from its reply at once, tells changed, and holds when the /state read after it fails', async () => {
  for (const [route, body, field, value] of [
    ['/observation/quiet', { quiet_until: QUIET }, 'quietUntil', Date.parse(QUIET)],
    ['/observation/meeting', { meeting: true }, 'meeting', true],
    ['/observation/paused', { paused_until: PAUSED }, 'pausedUntil', Date.parse(PAUSED)],
  ] as const) {
    let changed = 0;
    const o = new ObservationControl({ request: agentd({ 'GET /state': { status: 503, body: {} } }).request, now: () => 0, changed: () => { changed += 1; } });
    const read = o.wrote(route, body);
    assert.equal(o.state[field], value, route);
    assert.equal(changed, 1, route);
    await read;
    assert.equal(o.state[field], value, route);
  }
});

test('an end that passes: the read state counts quiet\'s meeting and the pause only until their end, and agentd is read again then', async () => {
  const end = Date.parse(QUIET);
  let now = end - 60_000;
  const timers: { ms: number; fn: () => void; on: boolean }[] = [];
  let changed = 0;
  const a = agentd({ 'GET /state': { status: 200, body: { observation: { paused_until: QUIET, meeting: true, off: false, quiet_until: QUIET } } } });
  const o = new ObservationControl({
    request: a.request, now: () => now, changed: () => { changed += 1; },
    after: (ms, fn) => {
      const t = { ms, fn, on: true };
      timers.push(t);
      return () => { t.on = false; };
    },
  });
  await o.load();
  assert.deepEqual([o.quietUntil(), o.meeting(), o.pausedUntil()], [end, true, end]);
  assert.deepEqual(timers.filter((t) => t.on).map((t) => t.ms), [60_000]);
  now = end;
  assert.deepEqual([o.quietUntil(), o.meeting(), o.pausedUntil()], [null, false, null], 'quiet\'s meeting is not a meeting of its own');
  const before = a.calls.length, told = changed;
  timers.find((t) => t.on)!.fn();
  assert.equal(changed, told + 1, 'the passed end goes out before agentd answers');
  assert.deepEqual(a.calls.slice(before), [['GET', '/state', undefined]]);
  await settle();
  const own = new ObservationControl({ request: agentd({ 'GET /state': { status: 200, body: { observation: { meeting: true } } } }).request, now: () => now });
  await own.load();
  assert.equal(own.meeting(), true, 'a meeting with no quiet holds');
});

test('a /state read that says observation is paused or in a meeting tells paused at once', async () => {
  for (const [observation, told] of [[{ paused_until: PAUSED }, 1], [{ meeting: true }, 1], [{}, 0], [{ paused_until: '2026-11-20T09:00:00.000+08:00' }, 0]] as const) {
    let paused = 0;
    const o = new ObservationControl({ request: agentd({ 'GET /state': { status: 200, body: { observation } } }).request,
      now: () => Date.parse(PAUSED) - 60_000, paused: () => { paused += 1; } });
    await o.load();
    assert.equal(paused, told, JSON.stringify(observation));
  }
});

test('setQuiet fails on an error status or a reply that is not an object, and leaves the state', async () => {
  for (const [reply, detail] of [[{ status: 409, body: { error: 'x' } }, 'HTTP 409'], [{ status: 200, body: '[1]' }, '后台的回包不是对象']] as const) {
    const a = agentd({ 'PUT /observation/quiet': reply });
    const o = new ObservationControl({ request: a.request, now: () => 0 });
    await assert.rejects(o.setQuiet(1), (e: unknown) => e instanceof BridgeFailure && e.code === 'failed' && e.detail === detail);
    assert.equal(o.state.quietUntil, null);
    assert.equal(a.calls.length, 1, 'no /state read after a failure');
  }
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
