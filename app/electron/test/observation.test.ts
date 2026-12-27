// 免打扰 as the shell holds it (src/main/ops/observation.ts), over a fake agentd.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObservationControl } from '../src/main/ops/observation.ts';
import { settle } from './wait.ts';
import { asObject } from '../../../protocol/ui-bridge/values.mts';

const LATER = '2026-11-20T01:00:00.000Z';

test('免打扰 and its end follow /state when the feed missed a change or restarted', async () => {
  let quiet = true;
  const o = new ObservationControl({
    request: async () => ({ status: 200, body: { observation: { quiet, quiet_until: quiet ? LATER : null } } }),
    paused() {}, changed() {},
  });
  o.receive({ event: 'gap', id: null, data: '{}' });
  await settle();
  assert.deepEqual(o.state, { quiet: true, quietUntil: Date.parse(LATER) });
  quiet = false;
  o.receive({ event: 'reset', id: null, data: '{}' });
  await settle();
  assert.deepEqual(o.state, { quiet: false, quietUntil: null });
});

test('免打扰 agentd tells of stops the intake at once, and an older /state answer does not take it back', async () => {
  let answer!: (r: { status: number; body: unknown }) => void;
  let paused = 0;
  const o = new ObservationControl({
    request: () => new Promise((resolve) => { answer = (r) => resolve({ status: r.status, body: asObject(r.body) }); }),
    paused: () => { paused += 1; },
    changed: () => {},
  });
  const event = (observation: object) => o.receive({ event: 'observation_state', id: '1', data: JSON.stringify({ off: false, ...observation }) });
  const read = o.load();
  event({ quiet: true, quiet_until: LATER });
  answer({ status: 200, body: { observation: { quiet: false, quiet_until: null, off: false } } });
  await read;
  assert.deepEqual([o.state, paused], [{ quiet: true, quietUntil: Date.parse(LATER) }, 1]);
  event({ quiet: true, quiet_until: null });
  assert.deepEqual([o.state, paused], [{ quiet: true, quietUntil: null }, 2]);
  // A screen read and its analysis say nothing of 免打扰.
  for (const data of [{ id: 'o1', state: 'captured' }, { analysis_id: 'a1', state: 'current' }]) o.receive({ event: 'observation', id: '2', data: JSON.stringify(data) });
  assert.deepEqual([o.state, paused], [{ quiet: true, quietUntil: null }, 2]);
  event({ quiet: false, quiet_until: null });
  assert.deepEqual([o.state, paused], [{ quiet: false, quietUntil: null }, 2]);
});
