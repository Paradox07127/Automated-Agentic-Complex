import assert from 'node:assert/strict';
import { test } from 'node:test';
import { singleInstance, type SingleInstanceOptions } from '../src/main/single-instance.ts';
import { settle } from './wait.ts';

const options = (o: Partial<SingleInstanceOptions>): SingleInstanceOptions => ({ requestLock: () => false, on: () => {}, ready: Promise.resolve(),
  showMain: () => {}, appPath: '', log: () => {}, freeBytes: () => 50e9, language: () => 'zh-Hans', lockHeld: () => true, alert: () => {}, ...o });

test('a second launch ends, and the running shell brings its main window forward once it has started', async () => {
  let again = () => {}, started = () => {}, shown = 0;
  assert.equal(singleInstance(options({ requestLock: () => true, on: (_event, listener) => { again = listener; },
    ready: new Promise((resolve) => { started = resolve; }), showMain: () => { shown += 1; } })), true);
  again();
  await settle();
  assert.equal(shown, 0);
  started();
  await settle();
  assert.equal(shown, 1);
  assert.equal(singleInstance(options({})), false);
});

test('a launch the full disk stops says so, but not when another instance runs or there is room', () => {
  for (const [free, held, alerts] of [[0, false, 1], [0, true, 0], [50e9, false, 0], [null, false, 0]] as const) {
    let alerted = 0;
    assert.equal(singleInstance(options({ freeBytes: () => free, lockHeld: () => held, alert: () => { alerted += 1; } })), false);
    assert.equal(alerted, alerts, `${free} ${held}`);
  }
});
