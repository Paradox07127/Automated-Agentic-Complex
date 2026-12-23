import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { stopChild } from '../src/main/child.ts';

test('a child that ignores its stop request is killed after the grace period, so the quit ends', async () => {
  const signals: string[] = [];
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: (signal: string) => signals.push(signal) });
  await stopChild(child as unknown as ChildProcess, () => {}, 20);
  assert.deepEqual(signals, ['SIGKILL']);
});
