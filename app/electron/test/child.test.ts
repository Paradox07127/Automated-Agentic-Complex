// src/main/child.ts: stopChild against a fake child process, and what a run's log says it died of.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { errorLineFailure, exitCause, stopChild } from '../src/main/child.ts';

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

test('stopChild sends SIGKILL after the grace period only to a child that has not exited, and waits for no grace otherwise', async () => {
  const { child, signals } = fakeChild();
  await stopChild(child, () => {}, 20);
  assert.deepEqual(signals, ['SIGKILL']);

  const asked = fakeChild(), started = performance.now();
  await stopChild(asked.child, () => setImmediate(asked.exit), 5000);
  assert.deepEqual(asked.signals, []);
  assert.ok(performance.now() - started < 1000, 'resolved on exit, not at the end of the grace period');

  const gone = fakeChild();
  gone.exit();
  await stopChild(gone.child, () => {}, 20);
  assert.deepEqual(gone.signals, []);
});

test('a long error line keeps its code', () => {
  const dir = mkdtempSync(join(tmpdir(), 'c-')), log = join(dir, 'log');
  try {
    writeFileSync(log, `loading\nerror: package_too_new: ${'x'.repeat(500)}\n`);
    assert.equal(errorLineFailure(exitCause(log, 0)!)?.code, 'package_too_new');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
