// `logs.read` over files in a scratch support dir.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { logsOps, MAX_LINES, readTail } from '../src/main/ops/logs.ts';
import type { LogLine } from '../../../protocol/ui-bridge/shell.mts';
import { opsContext } from './ops-context.ts';

const dir = mkdtempSync(join(tmpdir(), 'logs-ops-'));
after(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, 'logs'));
const read = (req: unknown) => logsOps(opsContext(dir))['logs.read']!([req as never], null as never) as
  { lines: LogLine[]; cursor: Record<string, number>; truncated: string[] };

test('a log replaced or refilled between polls starts at its first new line even past the old offset', () => {
  const path = join(dir, 'logs/helper.log'), ops = logsOps(opsContext(dir));
  const next = (after = {}) => ops['logs.read']!([{ sources: ['helper'], after }], null as never) as ReturnType<typeof read>;
  writeFileSync(path, 'first\n');
  const start = next();
  renameSync(path, path + '.1');
  writeFileSync(path, 'other\n');
  const replaced = next(start.cursor);
  assert.deepEqual(replaced.lines.map((l) => l.text), ['other']);
  writeFileSync(path, 'third\n一条\n部分');
  const refilled = next(replaced.cursor);
  assert.deepEqual(refilled.lines.map((l) => l.text), ['third', '一条']);
  appendFileSync(path, '内容\n');
  const continued = next(refilled.cursor);
  assert.deepEqual(continued.lines.map((l) => l.text), ['部分内容']);
  assert.deepEqual(next(continued.cursor).lines, []);
});

test('logs.read over MAX_LINES new lines in two sources returns the rest at the next read, none lost', () => {
  const write = (file: string, parity: number, count: number) => writeFileSync(join(dir, 'logs', file),
    Array.from({ length: count }, (_, i) => `${new Date(Date.UTC(2026, 10, 22) + i * 2 + parity).toISOString()} pid=1 n${i}\n`).join(''));
  write('agentd.log', 0, 0);
  write('companion.log', 1, 0);
  const sources = ['agentd', 'companion'], start = read({ sources });
  write('agentd.log', 0, MAX_LINES);
  write('companion.log', 1, MAX_LINES);
  const first = read({ sources, after: start.cursor }), second = read({ sources, after: first.cursor });
  assert.equal(first.lines.length, MAX_LINES);
  assert.equal(new Set([...first.lines, ...second.lines].map((l) => `${l.source} ${l.off}`)).size, 2 * MAX_LINES);
  assert.deepEqual([first.truncated, second.truncated], [[], []]);
  assert.deepEqual(read({ sources, after: second.cursor }).lines, []);
});

test('an earlier timestamp appended late cannot move the cursor past unsent lines', () => {
  const sources = ['agentd'];
  const batch = Array.from({ length: MAX_LINES + 1 }, (_, i) => `${new Date(Date.UTC(2026, 10, 22) - i).toISOString()} pid=1 n${i}\n`);
  writeFileSync(join(dir, 'logs/agentd.log'), batch.join(''));
  const first = read({ sources, after: { agentd: 0 } });
  const second = read({ sources, after: first.cursor });
  assert.equal(new Set([...first.lines, ...second.lines].map((l) => l.off)).size, batch.length);
  assert.equal(second.lines.length, 1);
  assert.deepEqual([first.truncated, second.truncated], [[], []]);
  assert.deepEqual(read({ sources }).truncated, sources);
});

test('the tail keeps a whole line at the byte boundary, and a partial last line waits', () => {
  const file = join(dir, 'logs/services.log');
  writeFileSync(file, 'first\r\n完整\npart');
  const size = Buffer.byteLength('完整\npart');
  assert.equal(readTail(file, size), '完整\n');
  assert.equal(readTail(file, size - 1), '');
});

test('the final newline of the error log does not count as a record', () => {
  const row = JSON.stringify({ t: '2026-11-22T00:00:00Z', code: 'op_failed', component: 'shell', message: 'failed' });
  writeFileSync(join(dir, 'logs/error.jsonl'), (row + '\n').repeat(500));
  const got = logsOps(opsContext(dir))['logs.errors']!([], null as never) as { records: unknown[] };
  assert.equal(got.records.length, 500);
});

test('a renderer line that starts with a bracket after its time is an entry of its own', () => {
  writeFileSync(join(dir, 'logs', 'avatar.log'), '2026-11-22T00:00:00.000Z done error=none\n2026-11-22T00:00:01.000Z [gpu] device failed\n  its detail\n');
  assert.deepEqual(read({ sources: ['avatar'] }).lines.map((l) => [l.text, l.more, l.level]),
    [['done error=none', [], 'info'], ['[gpu] device failed', ['  its detail'], 'err']]);
});

test('a line that names its Python level has that level, whatever its words say', () => {
  const lines = [['INFO agentd: error counters cleared', 'info'], ['WARNING sessions.own: start failed, trying again', 'warn'], ['CRITICAL agentd: no room', 'err'],
    ['DEBUG agentd: failed=3', 'dbg'], ['ERROR agentd: no answer', 'err'], ['listening failed', 'err'], ['last_error=none in 3 ms', 'info']] as const;
  writeFileSync(join(dir, 'logs', 'agentd.log'), lines.map(([text]) => `2026-11-22T00:00:00.000Z pid=7 ${text}\n`).join(''));
  assert.deepEqual(read({ sources: ['agentd'] }).lines.map((l) => [l.text, l.level]), lines);
});

test('a traceback holds the line of its exception, whatever the exception is called', () => {
  for (const end of ["Exception: fail", 'KeyboardInterrupt', 'subprocess.TimeoutExpired: Command timed out', 'sqlite3.OperationalError: locked']) {
    writeFileSync(join(dir, 'logs', 'agentd.log'), ['Traceback (most recent call last):', '  File "a.py", line 1', end, 'INFO agentd: up']
      .map((l) => `2026-11-22T00:00:00.000Z pid=7 ${l}\n`).join(''));
    assert.deepEqual(read({ sources: ['agentd'] }).lines.map((l) => [l.text, l.more, l.level]),
      [['Traceback (most recent call last):', ['  File "a.py", line 1', end], 'err'], ['INFO agentd: up', [], 'info']]);
  }
});

test('a normal refusal in the shell\'s log is a warning; a process that ended with an error or a failure is an error', () => {
  writeFileSync(join(dir, 'logs', 'companion.log'), ['QUICKINPUT web say attach refused(paused)', 'exit child=agentd status=1', 'exit child=agentd status=0',
    'host link: denied, failed', 'settings_save error=none', 'ended failed=none seconds=4', 'failed=none error=timeout',
    'failed=none_left'].map((l) => `2026-11-22T00:00:00.000Z ${l}\n`).join(''));
  assert.deepEqual(read({ sources: ['companion'] }).lines.map((l) => l.level), ['warn', 'err', 'info', 'err', 'info', 'info', 'err', 'err']);
});

test('the default voice engine\'s failure shows as an error in its own source', () => {
  mkdirSync(join(dir, 'agentd/breeze_cpp/logs'), { recursive: true });
  writeFileSync(join(dir, 'agentd/breeze_cpp/logs/server.out'), 'listening on 127.0.0.1\nerror: out of memory\n');
  assert.deepEqual(read({ sources: ['voiceBreeze'] }).lines.map((l) => [l.level, l.text]), [['info', 'listening on 127.0.0.1'], ['err', 'error: out of memory']]);
});

test('logs.read reads the shell\'s own logs only, never a path from the page', () => {
  for (const req of [{ sources: ['../config.json'] }, { sources: ['/etc/hosts'] }, { sources: ['agentd'], after: { agentd: -1 } }]) {
    assert.throws(() => read(req), { code: 'invalid_args' }, JSON.stringify(req));
  }
});
