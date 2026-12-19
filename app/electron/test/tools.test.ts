// runAgentdTool process tracking and bounded shutdown (src/main/ops/tools.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { activeToolCount, runAgentdTool, stopTools } from '../src/main/ops/tools.ts';

function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tools-lifecycle-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('stopTools terminates active runAgentdTool processes and awaits their clean exit', async () => {
  await withTemp(async (dir) => {
    writeFileSync(join(dir, 'wait.mjs'), [
      'process.stdout.write(JSON.stringify({ event: "progress", stage: "run", fraction: 0.1 }) + "\\n");',
      'setTimeout(() => {}, 30_000);',
    ].join('\n'));
    let started1!: () => void, started2!: () => void;
    const p1 = new Promise<void>((r) => { started1 = r; });
    const p2 = new Promise<void>((r) => { started2 = r; });
    const run1 = runAgentdTool(process.execPath, [], dir, 'wait.mjs', [], () => started1());
    const run2 = runAgentdTool(process.execPath, [], dir, 'wait.mjs', [], () => started2());
    await Promise.all([p1, p2]);
    assert.equal(activeToolCount(), 2);

    await stopTools(3000);
    assert.equal(activeToolCount(), 0);
    const [r1, r2] = await Promise.all([run1, run2]);
    assert.notEqual(r1.status, 0);
    assert.notEqual(r2.status, 0);
  });
});

test('stopTools escalates to SIGKILL when a tool ignores SIGTERM past timeoutMs',
  { skip: process.platform === 'win32' ? 'Windows has no catchable SIGTERM' : false }, async () => {
    await withTemp(async (dir) => {
      writeFileSync(join(dir, 'stubborn.mjs'), [
        'process.on("SIGTERM", () => {});',
        'process.stdout.write(JSON.stringify({ event: "progress", stage: "stubborn", fraction: 0.2 }) + "\\n");',
        'setTimeout(() => {}, 30_000);',
      ].join('\n'));
      let started!: () => void;
      const ready = new Promise<void>((r) => { started = r; });
      const run = runAgentdTool(process.execPath, [], dir, 'stubborn.mjs', [], () => started());
      await ready;
      assert.equal(activeToolCount(), 1);

      const t0 = Date.now();
      await stopTools(150);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `stopTools took too long: ${elapsed}ms`);
      assert.equal(activeToolCount(), 0);
      const result = await run;
      assert.notEqual(result.status, 0);
    });
  });

test('runAgentdTool with an already-aborted signal returns immediately without spawning or leaking tracked tools', async () => {
  await withTemp(async (dir) => {
    const abort = new AbortController();
    abort.abort();
    const before = activeToolCount();
    const result = await runAgentdTool(process.execPath, [], dir, 'nonexistent.mjs', [], undefined, abort.signal);
    assert.deepEqual(result, { last: '', status: -1, stderr: '' });
    assert.equal(activeToolCount(), before);
  });
});
