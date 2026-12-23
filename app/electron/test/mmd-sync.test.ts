// The shared MMD library's bake into the current character, over fake ports.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MmdSync, type MmdSyncResult } from '../src/common/mmd-sync.ts';
import { settle } from './wait.ts';

const RESULT: MmdSyncResult = { character: 'si', version: '1.2.4', baked: ['mmd_a'], renamed: [], music: [], removed: [], failed: [] };

test('one tool at a time writes the library: a switch cancels it and starts the next once it has exited, and a bake reloads her', async () => {
  const runs: { character: string; signal: AbortSignal; end(r: MmdSyncResult | null): void }[] = [];
  let reloads = 0;
  const sync = new MmdSync({ run: (character, _progress, signal) => new Promise((end) => { runs.push({ character, signal, end }); }),
    reload: async () => { reloads += 1; }, current: () => 'cedar', send: () => {}, log: () => {} });
  void sync.follow('si');
  void sync.follow('si');
  await settle();
  const next = sync.follow('cedar');
  await settle();
  assert.deepEqual(runs.map((r) => [r.character, r.signal.aborted]), [['si', true]]);
  runs[0]!.end(null);
  await settle();
  assert.deepEqual(runs.map((r) => r.character), ['si', 'cedar']);
  runs[1]!.end({ ...RESULT, character: 'cedar' });
  await next;
  assert.equal(reloads, 1);
});

test('舞蹈 turned off stops the bake under way, and an edit of hers does not start it again', async () => {
  let ended = false, runs = 0;
  const sync = new MmdSync({ run: (_character, _progress, signal) => new Promise((end) => {
    runs += 1;
    signal.addEventListener('abort', () => { ended = true; end(null); });
  }), reload: async () => {}, current: () => 'si', send: () => {}, log: () => {} });
  void sync.follow('si');
  await settle();
  sync.cancel();
  await settle();
  assert.equal(ended, true);
  await sync.without(async () => {});
  await settle();
  assert.deepEqual([runs, sync.state.running], [1, false]);
});
