// Her pause of the screen intake as the shell holds it (src/main/ops/observation.ts), over a fake agentd.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { ObservationControl } from '../src/main/ops/observation.ts';
import { asObject } from '../../../protocol/ui-bridge/values.mts';

mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 10, 20) });
const AHEAD = '2026-11-20T00:10:00.000Z', LATER = '2026-11-20T01:00:00.000Z';

function control(answer: (method: string) => Promise<{ status: number; body: unknown }>) {
  let paused = 0;
  const o = new ObservationControl({ request: async (method) => {
    const r = await answer(method);
    return { status: r.status, body: asObject(r.body) };
  }, paused: () => { paused += 1; }, changed: () => {} });
  const event = (observation: object) => o.receive({ event: 'observation_state', id: '1', data: JSON.stringify({ quiet_until: null, ...observation }) });
  return { o, event, paused: () => paused };
}

test('a pause agentd refuses fails, and a resume fails while agentd still holds the pause', async () => {
  await assert.rejects(control(async () => ({ status: 409, body: {} })).o.pause(60), { code: 'op_failed' });
  const { o } = control(async () => ({ status: 200, body: { paused_until: AHEAD } }));
  assert.equal(await o.pause(60), Date.parse(AHEAD));
  assert.equal(o.pausedUntil(), Date.parse(AHEAD));
  await assert.rejects(o.resume(), { code: 'unconfirmed' });
  mock.timers.tick(600_000);
  assert.equal(o.pausedUntil(), null);
});

test('a pause or a meeting agentd tells of stops the intake at once, and an older /state answer does not take it back', async () => {
  let answer!: (r: { status: number; body: unknown }) => void;
  const { o, event, paused } = control(() => new Promise((resolve) => { answer = resolve; }));
  const read = o.load();
  event({ paused_until: LATER, meeting: false });
  answer({ status: 200, body: { observation: { paused_until: null, meeting: false } } });
  await read;
  assert.deepEqual([o.pausedUntil(), paused()], [Date.parse(LATER), 1]);
  event({ paused_until: null, meeting: true });
  assert.deepEqual([o.meeting(), paused()], [true, 2]);
});

test('a screen read and its analysis leave the pause and the meeting as they are', () => {
  const { o, event } = control(async () => ({ status: 200, body: {} }));
  event({ paused_until: LATER, meeting: true });
  for (const data of [{ id: 'o1', state: 'captured' }, { analysis_id: 'a1', state: 'current' }]) o.receive({ event: 'observation', id: '2', data: JSON.stringify(data) });
  assert.deepEqual([o.pausedUntil(), o.meeting()], [Date.parse(LATER), true]);
});
