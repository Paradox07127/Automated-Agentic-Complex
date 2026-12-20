// The shared MMD library's bake into the current character: the state machine over fake ports, and the shell's runner
// over a fake motion_tool.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MotionFailureError } from '../src/common/character.ts';
import type { ImportProgress } from '../src/common/import-state.ts';
import { MmdSync, type MmdSyncResult } from '../src/common/mmd-sync.ts';
import { shellMmdSync } from '../src/main/ops/character.ts';
import { MMD_SYNC_IDLE, type MmdSyncState } from '../../../protocol/ui-bridge/motion.mts';

const RESULT: MmdSyncResult = { character: 'si', version: '1.2.4', baked: ['mmd_a'], renamed: [], music: [], removed: [], failed: [] };

interface Run { character: string; progress: (p: ImportProgress) => void; signal: AbortSignal; end(r: MmdSyncResult | null | Error): void }

function fixture() {
  const runs: Run[] = [], states: MmdSyncState[] = [], logs: string[] = [];
  let current: string | null = 'si', reloads = 0;
  const sync = new MmdSync({
    run: (character, progress, signal) => new Promise((resolve, reject) => {
      runs.push({ character, progress, signal, end: (r) => (r instanceof Error ? reject(r) : resolve(r)) });
    }),
    reload: async () => { reloads += 1; },
    current: () => current,
    send: (s) => states.push(s),
    log: (line) => logs.push(line),
  });
  const tick = () => new Promise((r) => setImmediate(r));
  return { sync, runs, states, logs, tick, reloads: () => reloads, setCurrent: (c: string | null) => { current = c; } };
}

test('a new current character runs mmd-sync once, shows its progress and reloads the renderer after a bake', async () => {
  const f = fixture();
  assert.deepEqual(f.sync.state, MMD_SYNC_IDLE);
  f.sync.follow(null);
  const done = f.sync.follow('si');
  f.sync.follow('si');
  await f.tick();
  assert.equal(f.runs.length, 1, 'the same character twice syncs once');
  assert.deepEqual(f.states, [{ running: true, character: 'si', total: 0, done: 0, failed: 0, stage: null, fraction: 0 }]);
  const run = f.runs[0]!;
  run.progress({ stage: 'read', fraction: 0.1, total: 3, done: 0 });
  run.progress({ stage: 'read', fraction: 0.105 });
  run.progress({ stage: 'read', fraction: 0.105, total: 4 });
  run.progress({ stage: 'write', fraction: 0.5, done: 2 });
  assert.deepEqual(f.states.slice(1), [
    { running: true, character: 'si', total: 3, done: 0, failed: 0, stage: 'read', fraction: 0.1 },
    { running: true, character: 'si', total: 4, done: 0, failed: 0, stage: 'read', fraction: 0.105 },
    { running: true, character: 'si', total: 4, done: 2, failed: 0, stage: 'write', fraction: 0.5 },
  ], 'a line within 0.01 of the bar moves it only with a new total');
  assert.throws(() => f.sync.checkIdle(), (e: unknown) => e instanceof MotionFailureError
    && e.failure.reason === 'busy' && e.failure.detail === '正在为角色转换共享库中的 MMD 动作');
  run.end({ ...RESULT, failed: [{ id: 'mmd_b', reason: 'missing_bones', detail: 'x' }] });
  await done;
  assert.equal(f.reloads(), 1);
  assert.deepEqual(f.sync.state, { running: false, character: null, total: 4, done: 2, failed: 1, stage: null, fraction: 0.5 },
    'idle keeps the last counts and fraction');
  f.sync.checkIdle();
});

test('a switch cancels the running sync and starts the next once it has exited; the cancelled one sends nothing more', async () => {
  const f = fixture();
  f.sync.follow('si');
  await f.tick();
  const first = f.runs[0]!;
  const next = f.sync.follow('cedar');
  assert.equal(first.signal.aborted, true);
  await f.tick();
  assert.equal(f.runs.length, 1, 'the library lock is the old tool\'s until it exits');
  const sent = f.states.length;
  first.progress({ stage: 'write', fraction: 0.9 });
  first.end(null);
  await f.tick();
  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[1]!.character, 'cedar');
  assert.deepEqual(f.states.slice(sent), [{ running: true, character: 'cedar', total: 0, done: 0, failed: 0, stage: null, fraction: 0 }]);
  f.runs[1]!.end({ ...RESULT, character: 'cedar', baked: [] });
  await next;
  assert.equal(f.states.at(-1)!.running, false);
});

test('the shell passes mmd-sync its arguments and the cancel signal; a cancelled tool that exits non-zero is no failure', async () => {
  const calls: { args: string[]; signal: AbortSignal }[] = [];
  const logs: string[] = [];
  let finish: (r: { last: string; status: number; stderr: string }) => void = () => {};
  const shell = shellMmdSync({
    catalog: '/lib/current.json',
    runTool: (script, args, _progress, signal) => {
      calls.push({ args: [script, ...args], signal });
      return new Promise((r) => { finish = r; });
    },
    reload: async () => {}, current: () => 'cedar', log: (line) => logs.push(line),
  });
  shell.sync.follow('si');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls[0]!.args, ['motion_tool.py', 'mmd-sync', '--library', '/lib', '--character', 'si']);
  const next = shell.sync.follow('cedar');
  assert.equal(calls[0]!.signal.aborted, true);
  finish({ last: '', status: -1, stderr: 'Terminated' });
  await new Promise((r) => setImmediate(r));
  assert.equal(logs.length, 0);
  finish({ last: JSON.stringify({ ...RESULT, character: 'cedar', baked: [] }), status: 0, stderr: '' });
  await next;
  assert.equal(calls.length, 2);
  assert.equal(shell.sync.state.running, false);
});
