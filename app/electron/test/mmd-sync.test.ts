// The shared MMD library's bake into the current character, over fake ports.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MmdSync, type MmdSyncResult } from '../src/common/mmd-sync.ts';
import { shellMmdSync } from '../src/main/ops/character.ts';
import { writeLibrary } from './character-package.ts';
import { settle } from './wait.ts';

const RESULT: MmdSyncResult = { character: 'si', version: '1.2.4', baked: ['mmd_a'], music: [], removed: [], failed: [] };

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

test('an edit of hers while a bake waits for her to be idle does not lose the bake: she is reloaded after it', async () => {
  let baked = ['mmd_a'], waits = true, reloads = 0;
  const sync = new MmdSync({ run: async () => { const r = { ...RESULT, baked }; baked = []; return r; },
    reload: (signal) => new Promise((end) => {
      if (waits) return signal.addEventListener('abort', () => end());
      reloads += 1;
      end();
    }), current: () => 'si', send: () => {}, log: () => {} });
  void sync.follow('si');
  await settle();
  await sync.without(async () => { waits = false; });
  await settle();
  assert.deepEqual([reloads, sync.state.running], [1, false]);
});

test('new packages for the followed character bake her dances again, those of others do not', async () => {
  const runs: string[] = [];
  const sync = new MmdSync({ run: async (character) => { runs.push(character); return { ...RESULT, baked: [] }; }, reload: async () => {}, current: () => 'si', send: () => {}, log: () => {} });
  await sync.follow('si');
  for (const id of ['cedar', 'si']) await sync.without(async () => sync.installed([id]));
  await settle();
  assert.deepEqual(runs, ['si', 'si']);
});

test('舞蹈 turned on while a change of hers runs starts the sync after it', async () => {
  const runs: string[] = [];
  const sync = new MmdSync({ run: async (character) => { runs.push(character); return { ...RESULT, baked: [] }; }, reload: async () => {}, current: () => 'si', send: () => {}, log: () => {} });
  await sync.without(async () => { void sync.follow('si'); });
  await settle();
  assert.deepEqual(runs, ['si']);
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

test('a launch starts no program while the dances and her package are as the last sync left them; a new dance or a new package does', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mmd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const catalog = writeLibrary(dir, [{ id: 'si', entries: { 'character.json': { id: 'si' } } }]);
  mkdirSync(join(dir, 'mmd-library'));
  const list = (text: string) => writeFileSync(join(dir, 'mmd-library', 'index.json'), text);
  let runs = 0, failed: MmdSyncResult['failed'] = [];
  const launch = async () => {
    const before = runs;
    await shellMmdSync({ catalog, runTool: async () => {
      runs += 1;
      return { status: 0, stderr: '', last: JSON.stringify({ ...RESULT, baked: [], failed }) };
    }, reload: async () => {}, current: () => 'si', log: () => {} }).sync.follow('si');
    return runs - before;
  };
  list('one');
  failed = [{ id: 'mmd_a', reason: 'bake_failed', detail: '' }];
  assert.deepEqual([await launch(), await launch()], [1, 1], 'a dance that did not go in is tried again');
  failed = [];
  assert.deepEqual([await launch(), await launch()], [1, 0]);
  list('two');
  assert.deepEqual([await launch(), await launch()], [1, 0]);
  mkdirSync(join(dir, 'user', 'si', '1.0.0'), { recursive: true });
  assert.deepEqual([await launch(), await launch()], [1, 0]);
});
