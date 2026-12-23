import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImportTracker } from '../src/common/import-state.ts';

test('a second import is refused while one runs, and a failed one leaves the bar idle and her as she is', async () => {
  const tracker = new ImportTracker(() => {});
  let ran = false;
  await assert.rejects(tracker.run('motion', 'dance', async (progress) => {
    await assert.rejects(tracker.run('voice', 'si', async () => { ran = true; }, async () => {}));
    progress({ stage: 'read', fraction: 0.5 });
    assert.deepEqual([tracker.state.kind, tracker.state.stage, tracker.state.fraction], ['motion', 'read', 0.5]);
    throw new Error('bad vmd');
  }, async () => { ran = true; }), /bad vmd/);
  assert.deepEqual([ran, tracker.state.running], [false, false]);
});
