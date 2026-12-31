import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runAgentdTool, stopTools } from '../src/main/ops/tools.ts';
import { processAlive } from '../src/main/platform/index.ts';
import { until } from './wait.ts';

/** A tool that ignores SIGTERM and writes its pid to `pid` in its folder. */
const STUBBORN = `import { writeFileSync } from 'node:fs';
  process.on("SIGTERM", () => {});
  writeFileSync('pid', String(process.pid));
  process.stdout.write(JSON.stringify({ event: "progress", stage: "x", fraction: 0.2 }) + "\\n");
  setTimeout(() => {}, 30_000);`;

test('stopTools ends a tool that ignores SIGTERM, and one cancelled before it started never runs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'stubborn.mjs'), STUBBORN);
  let progress = () => {};
  const ready = new Promise<void>((r) => { progress = r; });
  await runAgentdTool(process.execPath, [], dir, 'stubborn.mjs', [], () => assert.fail('it ran'), AbortSignal.abort());
  const run = runAgentdTool(process.execPath, [], dir, 'stubborn.mjs', [], progress);
  await ready;
  const from = Date.now();
  await stopTools(150);
  assert.ok(Date.now() - from < 2000);
  assert.equal(processAlive(Number(readFileSync(join(dir, 'pid'), 'utf8'))), false);
  assert.notEqual((await run).status, 0);
});

test('a cancelled import that ignores SIGTERM is killed 3 s later', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'stubborn.mjs'), STUBBORN);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cancel = new AbortController();
  const run = runAgentdTool(process.execPath, [], dir, 'stubborn.mjs', [], () => {
    cancel.abort();
    t.mock.timers.tick(3000);
  }, cancel.signal);
  assert.notEqual((await run).status, 0);
});

test('no import tool outlives the app', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'stubborn.mjs'), STUBBORN);
  const app = `import { runAgentdTool } from ${JSON.stringify(new URL('../src/main/ops/tools.ts', import.meta.url).href)};
    void runAgentdTool(process.execPath, [], ${JSON.stringify(dir)}, 'stubborn.mjs', [], () => process.exit(0));`;
  spawnSync(process.execPath, ['--input-type=module', '-e', app], { timeout: 20_000 });
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  assert.ok(pid > 0);
  assert.ok(await until(2, () => !processAlive(pid)));
});
