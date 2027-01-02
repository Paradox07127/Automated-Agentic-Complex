import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import type { App } from 'electron';
import { crashDumps, recordCrashes } from '../src/main/crash.ts';
import { flushLogs, recordError, setErrorBuild, slip } from '../src/main/log.ts';
import { dumpCrash } from '../src/main/native-crash.ts';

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
  recordCrashes(dir, app as unknown as App, { start: (o) => started.push(o) }, '1', main as unknown as NodeJS.Process);
  assert.deepEqual(started, [{ uploadToServer: false }]);
  assert.deepEqual(crashDumps(dir).map((path) => basename(path)), ['e.dmp', 'd.dmp', 'c.dmp']);
  const gone = (reason: string, type = 'GPU', serviceName?: string) => app.emit('child-process-gone', {}, { type, reason, exitCode: 11, serviceName });
  gone('clean-exit');
  gone('killed');
  gone('crashed');
  gone('oom', 'Utility', 'audio.mojom.AudioService');
  main.emit('uncaughtException', new TypeError('no such row'));
  main.emit('unhandledRejection', 'plain');
  app.emit('will-quit');
  gone('killed');
  await flushLogs();
  assert.deepEqual(readFileSync(join(dir, 'logs', 'error.jsonl'), 'utf8').trim().split('\n').map((line) => {
    const r = JSON.parse(line);
    return `${r.code} ${r.message}${r.req ? ` ${r.req}` : ''}`;
  }), ['shell_process_gone GPU crashed status=11 process.gpu', 'shell_process_gone Utility oom status=11 process.audio', 'shell_exception no such row', 'shell_exception plain']);
});

test('a crash folder that cannot be used does not keep the app from starting, and its errors are still recorded', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-')), crashes = join(dir, 'logs', 'crashes');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const start = () => {
    const main = new EventEmitter();
    recordCrashes(dir, Object.assign(new EventEmitter(), { setPath() {} }) as unknown as App, { start() {} }, '1', main as unknown as NodeJS.Process);
    return main;
  };
  mkdirSync(join(crashes, 'run.json'), { recursive: true });
  start();
  rmSync(crashes, { recursive: true });
  writeFileSync(crashes, '');
  start().emit('uncaughtException', new TypeError('no such row'));
  await flushLogs();
  assert.equal(JSON.parse(readFileSync(join(dir, 'logs', 'error.jsonl'), 'utf8')).message, 'no such row');
});

/** A minidump as Crashpad lays it out, of `pid` stopped at `offset` in the second of two modules. */
function minidump(pid: number, windows: boolean, code: number, modules: [string, string], offset: number): Buffer {
  const b = Buffer.alloc(4096), pc = 0x200000000n + BigInt(offset);
  b.write('MDMP');
  b.writeUInt32LE(4, 8);
  b.writeUInt32LE(32, 12);
  for (const [i, [type, at]] of [[4, 100], [6, 400], [7, 600], [15, 700]].entries()) {
    b.writeUInt32LE(type!, 32 + 12 * i);
    b.writeUInt32LE(at!, 40 + 12 * i);
  }
  b.writeUInt32LE(2, 100);
  for (const [i, name] of modules.entries()) {
    const m = 104 + 108 * i, text = 2000 + 500 * i;
    b.writeBigUInt64LE(BigInt(i + 1) * 0x100000000n, m);
    b.writeUInt32LE(0x1000000, m + 8);
    b.writeUInt32LE(text, m + 20);
    b.writeUInt32LE(2 * name.length, text);
    b.write(name, text + 4, 'utf16le');
  }
  b.writeUInt32LE(code, 408);
  b.writeBigUInt64LE(windows ? pc : 0n, 424);
  b.writeUInt32LE(1000, 564);
  b.writeBigUInt64LE(pc, 1264);
  b.writeUInt32LE(windows ? 2 : 0x8101, 620);
  b.writeUInt32LE(pid, 708);
  return b;
}

test('the crash that ended the main process is recorded at the next start, once, with its build; one of its children is not', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-')), dumps = join(dir, 'logs', 'crashes', 'pending');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dumps, { recursive: true });
  const start = (build: string) => recordCrashes(dir, Object.assign(new EventEmitter(), { setPath() {} }) as unknown as App, { start() {} }, build,
    new EventEmitter() as unknown as NodeJS.Process);
  start('old');
  const later = Date.now() / 1000 + 5;
  for (const [name, dump] of [['main', minidump(process.pid, false, 6, ['/Applications/A.app/Contents/MacOS/A', '/x/Electron Framework'], 0x1a2b)],
    ['cut', minidump(process.pid, false, 1, ['/x/A', '/x/b'], 0).subarray(0, 300)], ['child', minidump(process.pid + 1, false, 1, ['/x/ac-helper', '/x/libsystem'], 0x10)]] as const) {
    writeFileSync(join(dumps, `${name}.dmp`), dump);
    utimesSync(join(dumps, `${name}.dmp`), later, later);
  }
  start('new');
  utimesSync(join(dir, 'logs', 'crashes', 'run.json'), later + 5, later + 5);
  start('new');
  await flushLogs();
  const records = readFileSync(join(dir, 'logs', 'error.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(records.map(({ message, build, errors }) => ({ message, build, errors })),
    [{ message: 'main SIGTRAP', build: 'old', errors: [{ type: 'SIGTRAP', at: ['electron+0x1a2b'] }] }]);
  assert.deepEqual(dumpCrash(minidump(7, true, 0xc0000005, ['C:\\a\\Agentic Complex.exe', 'C:\\a\\preview.node'], 0x10)),
    { pid: 7, link: { type: '0xC0000005', at: ['preview.node+0x10'] } });
});

test('what the system or the user ended is no error: by how it ended, or one without an error of its own once Windows asked to end the session', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-')), app = Object.assign(new EventEmitter(), { setPath() {} });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  recordCrashes(dir, app as unknown as App, { start() {} }, '1', new EventEmitter() as unknown as NodeJS.Process);
  const ended = (exit: number | string) => recordError(dir, { component: 'helper', code: 'helper_exit', message: `${exit}`, exit, fault: { cause: 'crashed' } });
  for (const exit of ['SIGTERM', 'SIGKILL', 'SIGSEGV', 0xc0000142]) ended(exit);
  for (const exit of [1073807364, 0xc000013a, 0xc000013a | 0]) ended(exit);
  const win = new EventEmitter();
  app.emit('browser-window-created', {}, win);
  win.emit('query-session-end');
  for (const exit of [0xc0000005, 0xc0000142, 1]) ended(exit);
  const agentd = { component: 'agentd', code: 'agentd_exit', pid: 7, exit: 1 } as const, errors = [{ type: 'KeyError', at: ['daemon/main.py:9:0'] }];
  recordError(dir, { ...agentd, message: 'with a traceback', fault: { cause: 'crashed', errors } });
  recordError(dir, { ...agentd, message: 'held up', exit: undefined, fault: { cause: 'timed_out', errors } });
  recordError(dir, { component: 'bridge', code: 'op_failed', message: 'still told', fault: {} });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 130_000 });
  ended(2);
  await flushLogs();
  assert.deepEqual(readFileSync(join(dir, 'logs', 'error.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).message),
    ['SIGKILL', 'SIGSEGV', `${0xc0000142}`, `${0xc0000005}`, 'with a traceback', 'still told', '2']);
});

test('a process that could not start because Windows ends the session is no error, though Windows never asked the shell; on its own it is', async (t) => {
  const ends = async (...exits: number[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'crash-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const exit of exits) recordError(dir, { component: 'helper', code: 'helper_exit', message: `${exit}`, exit, fault: { cause: 'crashed' } });
    await flushLogs();
    const path = join(dir, 'logs', 'error.jsonl');
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line).exit) : [];
  };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 1_000_000 });
  assert.deepEqual(await ends(0xc0000142), [0xc0000142]);
  assert.deepEqual(await ends(1073807364, 0xc0000142), []);
  t.mock.timers.tick(130_000);
  assert.deepEqual(await ends(0xc0000142), [0xc0000142]);
});

test('an error the app goes on after is recorded when the program made it, and not for a network, a file or a refusal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'crash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  setErrorBuild('1', dir);
  for (const e of [new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }), new Error('HTTP 500'), 'text',
    Object.assign(new Error('gone'), { code: 'ENOENT' }), new Error('wrapped', { cause: new TypeError('x of undefined') })]) slip(e);
  await flushLogs();
  const [line, ...more] = readFileSync(join(dir, 'logs', 'error.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([line.code, line.message, line.cause, more], ['shell_exception', 'wrapped', 'internal', []]);
});
