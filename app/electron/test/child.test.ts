import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { stopChild } from '../src/main/child.ts';

test('a child that ignores its stop request is killed after the grace period and counts as stopped once it exited', async () => {
  const signals: string[] = [];
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: (signal: string) => signals.push(signal) });
  let stopped = false;
  const stop = stopChild(child as unknown as ChildProcess, () => {}, 20).then(() => { stopped = true; });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual([signals, stopped], [['SIGKILL'], false]);
  child.emit('exit');
  await stop;
});
