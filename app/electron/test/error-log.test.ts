import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ErrorLog } from '../src/common/error-record.ts';
import { appendLog, flushLogs } from '../src/main/log.ts';

const LIMIT = 20 * 1024 * 1024;

test('the line written as the app dies is in the log', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = `import { appendLog } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/main/log.ts')).href)};
appendLog(${JSON.stringify(dir)}, 'companion', 'last words');
process.exit(0);`;
  spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 60_000 });
  assert.match(readFileSync(join(dir, 'logs/companion.log'), 'utf8'), /last words\n$/);
});

test('no log fills the disk while the app runs: past 20 MiB the shell\'s own and one a child holds open start again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = mkdtempSync(join(tmpdir(), 'rot-')), logs = join(dir, 'logs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = async (line: string) => {
    appendLog(dir, 'companion', line);
    await flushLogs();
  };
  await write('first');
  truncateSync(join(logs, 'companion.log'), LIMIT + 1);
  const child = openSync(join(logs, 'avatar.log'), 'a');
  t.after(() => closeSync(child));
  truncateSync(join(logs, 'avatar.log'), LIMIT + 1);
  t.mock.timers.tick(60_000);
  await write('a minute on');
  assert.ok(statSync(join(logs, 'companion.log.1')).size > LIMIT);
  assert.match(readFileSync(join(logs, 'companion.log'), 'utf8'), /^\S+ pid=\d+ companion: a minute on\n$/);
  writeSync(child, 'new\n');
  assert.equal(readFileSync(join(logs, 'avatar.log'), 'utf8'), 'new\n');
});

test('the logs are the user\'s alone, those a version before left open too', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'logs-')), logs = join(dir, 'logs'), mode = (path: string) => statSync(path).mode & 0o777;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(logs);
  writeFileSync(join(logs, 'old.log'), '');
  for (const [path, open] of [[dir, 0o755], [logs, 0o755], [join(logs, 'old.log'), 0o644]] as const) chmodSync(path, open);
  appendLog(dir, 'companion', 'x');
  await flushLogs();
  assert.deepEqual([dir, logs, join(logs, 'old.log'), join(logs, 'companion.log')].map(mode), [0o700, 0o700, 0o600, 0o600]);
});

for (const [what, spoil] of [['deleted', () => {}], ['made unreadable', (logs: string) => mkdirSync(logs, { mode: 0 })]] as const) {
  test(`a minute after the logs folder was ${what} the app logs again`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const dir = mkdtempSync(join(tmpdir(), 'gone-')), logs = join(dir, 'logs');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    appendLog(dir, 'companion', 'x');
    await flushLogs();
    rmSync(logs, { recursive: true });
    spoil(logs);
    t.mock.timers.tick(61_000);
    appendLog(dir, 'companion', 'y');
    await flushLogs();
    assert.match(readFileSync(join(logs, 'companion.log'), 'utf8'), /: y\n$/);
  });
}

test('an error record keeps only the start of a long detail', () => {
  const lines: string[] = [], log = new ErrorLog((line) => lines.push(line));
  log.record({ component: 'shell', code: 'op_failed', message: 'm'.repeat(1000), detail: 'd'.repeat(5000) });
  log.flush(true);
  const [first] = lines.map((line) => JSON.parse(line) as { message: string; detail: string });
  assert.deepEqual([first!.message.length, first!.detail.length], [300, 500]);
});

test('a failure told late keeps the time it happened at', () => {
  const lines: string[] = [];
  new ErrorLog((line) => lines.push(line), () => 5000).record({ component: 'host', code: 'host_exit', message: 'signal=SIGSEGV', at: 1000 });
  assert.equal((JSON.parse(lines[0]!) as { t: string }).t, '1970-01-01T00:00:01.000Z');
});

test('within a minute two ways one process ended are two lines, a repeat of one is a count', () => {
  const lines: string[] = [], log = new ErrorLog((line) => lines.push(line), () => 0);
  const helper = { component: 'helper', code: 'helper_exit', message: 'helper stopped' } as const;
  for (const exit of ['signal=SIGSEGV', 'status=1', 'status=1']) log.record({ ...helper, exit });
  for (const cause of ['crashed', 'version_mismatch'] as const) log.record({ ...helper, fault: { cause } });
  log.flush(true);
  assert.deepEqual(lines.map((line) => JSON.parse(line) as { exit?: string; cause?: string; count?: number }).map(({ exit, cause, count }) => [exit ?? cause, count]),
    [['signal=SIGSEGV', 1], ['status=1', 1], ['crashed', 1], ['version_mismatch', 1], ['status=1', 1]]);
});
