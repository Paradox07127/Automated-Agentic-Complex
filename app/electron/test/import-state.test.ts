// The imports' progress: the tools' progress lines, the state `character.importState` answers, and the
// tool runner that reads the lines as they come (ImportTool.run).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MotionFailureError } from '../src/common/character.ts';
import { ImportTracker } from '../src/common/import-state.ts';
import { runAgentdTool } from '../src/main/ops/tools.ts';
import { IMPORT_IDLE, type ImportState } from '../../../protocol/ui-bridge/motion.mts';

const line = (o: Record<string, unknown>) => JSON.stringify(o);

function tracked(): { tracker: ImportTracker; sent: ImportState[] } {
  const sent: ImportState[] = [];
  return { tracker: new ImportTracker((s) => sent.push(s)), sent };
}

const running = (stage: ImportState['stage'], fraction: number): ImportState => ({ running: true, kind: 'motion', title: 'dance', stage, fraction });

test('ImportTracker.run: a failed tool goes idle without reloading and passes the failure on', async () => {
  const { tracker, sent } = tracked();
  let reloaded = false;
  await assert.rejects(tracker.run('outfit', 'Red Coat', async (progress) => {
    progress({ stage: 'read', fraction: 0 });
    throw new Error('bad mod');
  }, async () => { reloaded = true; }), /bad mod/);
  assert.equal(reloaded, false);
  assert.deepEqual(sent, [{ running: true, kind: 'outfit', title: 'Red Coat', stage: null, fraction: 0 },
    { running: true, kind: 'outfit', title: 'Red Coat', stage: 'read', fraction: 0 }, IMPORT_IDLE]);
});

test('ImportTracker.run: a second import while one runs is refused as busy and leaves the running one\'s state', async () => {
  const { tracker, sent } = tracked();
  let ran = false;
  await tracker.run('motion', 'dance', async (progress) => {
    await assert.rejects(tracker.run('voice', 'si', async () => { ran = true; }, async () => {}),
      (e: unknown) => e instanceof MotionFailureError && e.failure.reason === 'busy');
    progress({ stage: 'read', fraction: 0.5 });
    assert.deepEqual(tracker.state, running('read', 0.5));
  }, async () => {});
  assert.equal(ran, false);
  assert.ok(sent.every((s) => s.kind !== 'voice'));
  assert.deepEqual(tracker.state, IMPORT_IDLE);
});

test('runAgentdTool stops the tool when its signal aborts and settles once it has exited', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tool-'));
  try {
    writeFileSync(join(dir, 'bake.mjs'), [
      `process.stdout.write(${JSON.stringify(line({ event: 'progress', stage: 'write', fraction: 0.1 }) + '\n')});`,
      'setTimeout(() => {}, 20_000);',
    ].join('\n'));
    const abort = new AbortController();
    let started!: () => void;
    const progressed = new Promise<void>((r) => { started = r; });
    const run = runAgentdTool(process.execPath, [], dir, 'bake.mjs', ['mmd-sync'], () => started(), abort.signal);
    await progressed;
    abort.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([run, new Promise<string>((r) => { timer = setTimeout(() => r('still running 5 s after the abort'), 5000); })]);
    clearTimeout(timer);
    assert.notEqual(result, 'still running 5 s after the abort');
    assert.notEqual((result as { status: number }).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
