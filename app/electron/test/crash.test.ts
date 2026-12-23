import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { App } from 'electron';
import { crashDumps, recordCrashes } from '../src/main/crash.ts';
import { flushLogs } from '../src/main/log.ts';

test('a crash leaves a record and at most three dumps, uploads nothing; a clean exit or one at quit leaves none', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-')), dumps = join(dir, 'logs', 'crashes', 'completed');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  mkdirSync(dumps, { recursive: true });
  for (const [i, name] of ['a', 'b', 'c', 'd', 'e'].entries()) {
    writeFileSync(join(dumps, `${name}.dmp`), '');
    utimesSync(join(dumps, `${name}.dmp`), i + 1, i + 1);
  }
  const app = Object.assign(new EventEmitter(), { setPath() {} }), main = new EventEmitter(), started: unknown[] = [];
  recordCrashes(dir, app as unknown as App, { start: (o) => started.push(o) }, main as unknown as NodeJS.Process);
  assert.deepEqual(started, [{ uploadToServer: false }]);
  assert.deepEqual(crashDumps(dir).map((path) => basename(path)), ['e.dmp', 'd.dmp', 'c.dmp']);
  const gone = (reason: string) => app.emit('child-process-gone', {}, { type: 'GPU', reason, exitCode: 11 });
  gone('clean-exit');
  gone('crashed');
  main.emit('uncaughtException', new TypeError('no such row'));
  main.emit('unhandledRejection', 'plain');
  app.emit('will-quit');
  gone('killed');
  await flushLogs();
  assert.deepEqual(readFileSync(join(dir, 'logs', 'error.jsonl'), 'utf8').trim().split('\n').map((line) => {
    const r = JSON.parse(line);
    return `${r.code} ${r.message}`;
  }), ['shell_process_gone GPU crashed status=11', 'shell_exception no such row', 'shell_exception plain']);
});
