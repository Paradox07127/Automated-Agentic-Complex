// src/main/child.ts's stopChild against a fake child process.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { stopChild } from '../src/main/child.ts';

/** A child that exits when `exit()` is called and records the signals it was sent. */
function fakeChild() {
  const signals: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null, signalCode: null as string | null,
    kill: (signal: string) => { signals.push(signal); return true; },
  });
  const exit = () => { child.exitCode = 0; child.emit('exit', 0, null); };
  return { child: child as unknown as ChildProcess, signals, exit };
}

test('stopChild sends SIGKILL after the grace period to a child that has not exited', async () => {
  const { child, signals } = fakeChild();
  await stopChild(child, () => {}, 20);
  assert.deepEqual(signals, ['SIGKILL']);
});
