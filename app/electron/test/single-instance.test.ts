// One shell per support dir (src/main/single-instance.ts) over a fake lock.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendLog, flushLogs, logPath } from '../src/main/log.ts';
import { singletonLockHeld } from '../src/main/platform/index.ts';
import { diskFreeBytes, singleInstance, type SingleInstanceOptions } from '../src/main/single-instance.ts';
import { settle } from './wait.ts';

/** Locks keyed by support dir, as Electron's lock is keyed by userData, which index.ts puts under the support dir. */
function fakeLocks() {
  const held = new Set<string>();
  return (supportDir: string) => () => {
    if (held.has(supportDir)) return false;
    held.add(supportDir);
    return true;
  };
}

/** An app whose events are emitted by hand; `showMain` counts. */
function fakeApp() {
  const listeners = new Map<string, (() => void)[]>();
  let ready = () => {};
  const app = {
    shown: 0,
    ready: new Promise<void>((resolve) => { ready = resolve; }),
    on: ((event, listener) => { listeners.set(event, [...listeners.get(event) ?? [], listener]); }) as SingleInstanceOptions['on'],
    emit: (event: string) => { for (const l of listeners.get(event) ?? []) l(); },
    events: () => [...listeners.keys()],
    start: () => ready(),
  };
  return app;
}


/** Disk ports with plenty of room, no alert shown. */
const ROOMY = { freeBytes: () => 50e9, language: () => 'zh-Hans' as const, lockHeld: () => true, alert: () => { throw new Error('no alert'); } };

test('a second shell on the same support dir logs LOCKED and is told to exit; one on another support dir runs', () => {
  const lock = fakeLocks(), lines: string[] = [];
  const run = (supportDir: string, pid: number) => {
    const app = fakeApp();
    return singleInstance({ requestLock: lock(supportDir), on: app.on, ready: app.ready, showMain: () => {}, pid, appPath: '/A.app',
      log: (l) => lines.push(`${supportDir} ${l}`), ...ROOMY });
  };
  assert.equal(run('/s/one', 10), true);
  assert.equal(run('/s/two', 11), true);
  assert.deepEqual(lines, []);
  assert.equal(run('/s/one', 12), false);
  assert.deepEqual(lines, ['/s/one LOCKED pid=12 app=/A.app: another instance holds the single-instance lock']);
});

test('a lock refused on a full disk with no running instance says so in a native alert in the UI language; with one running, with room, or room unknown, it is LOCKED', () => {
  for (const [free, language, held, alerted] of [[0, 'zh-Hans', false, ['磁盘空间不足，无法启动', '腾出一些空间后再打开。']],
    [4096, 'en', false, ['Not enough disk space to start', 'Free up some space, then open the app again.']],
    [4096, 'ja', false, ['ディスクの空き容量が足りないため、起動できません', '空き容量を増やしてから、もう一度開いてください。']],
    [4096, 'zh-Hans', true, []], [50e9, 'zh-Hans', false, []], [null, 'zh-Hans', false, []]] as const) {
    const app = fakeApp(), alerts: string[] = [], lines: string[] = [];
    const ok = singleInstance({ requestLock: () => false, on: app.on, ready: app.ready, showMain: () => {}, pid: 12, appPath: '/A.app',
      log: (l) => lines.push(l), freeBytes: () => free, language: () => language, lockHeld: () => held,
      alert: (title, detail) => alerts.push(title, detail) });
    const where = `${free} ${language} ${held}`;
    assert.equal(ok, false, where);
    assert.deepEqual(alerts, alerted, where);
    assert.deepEqual(lines, [alerted.length > 0 ? `NO_SPACE pid=12 app=/A.app: the single-instance lock cannot be made, the disk is full`
      : 'LOCKED pid=12 app=/A.app: another instance holds the single-instance lock'], where);
  }
});

test('NO_SPACE is in the log before the alert shows; a log it cannot be written to puts it on stderr, other unwritten lines do not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'no-space-'));
  const write = process.stderr.write;
  let stderr = '';
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; }) as typeof process.stderr.write;
  try {
    writeFileSync(join(dir, 'file'), '');
    const launch = (supportDir: string, at: (alerted: string) => void) => singleInstance({ requestLock: () => false, on: fakeApp().on,
      ready: Promise.resolve(), showMain: () => {}, pid: 12, appPath: '/A.app', log: (l) => appendLog(supportDir, 'companion', l),
      freeBytes: () => 0, language: () => 'en', lockHeld: () => false, alert: () => at(stderr) });
    let logged = '';
    assert.equal(launch(join(dir, 'roomy'), () => { logged = readFileSync(logPath(join(dir, 'roomy'), 'companion'), 'utf8'); }), false);
    assert.match(logged, /companion: NO_SPACE pid=12 app=\/A\.app: /);
    assert.equal(stderr, '');
    // A support dir under a plain file can have no logs.
    let before = '';
    assert.equal(launch(join(dir, 'file', 'support'), (seen) => { before = seen; }), false);
    assert.match(before, /companion: NO_SPACE pid=12 app=\/A\.app: the single-instance lock cannot be made, the disk is full\n$/);
    stderr = '';
    appendLog(join(dir, 'file', 'support'), 'companion', 'a later line');
    await flushLogs();
    assert.equal(stderr, '');
  } finally {
    process.stderr.write = write;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the macOS lock names a running instance when its symlink points at a live pid of this host; a dead pid or no lock names none, anything else is held',
  { skip: process.platform === 'win32' ? 'symlinks need privileges on Windows' : false }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'singleton-'));
    try {
      const lock = join(dir, 'SingletonLock');
      assert.equal(singletonLockHeld(dir, 'mac'), false, 'no lock');
      symlinkSync(`${hostname()}-${process.pid}`, lock);
      assert.equal(singletonLockHeld(dir, 'mac'), true, 'this live process');
      assert.equal(singletonLockHeld(dir, 'mac', hostname(), () => false), false, 'a dead pid');
      rmSync(lock);
      symlinkSync(`another-host-${process.pid}`, lock);
      assert.equal(singletonLockHeld(dir, 'mac', hostname(), () => false), true, 'another host');
      rmSync(lock);
      symlinkSync(`${hostname()}-x`, lock);
      assert.equal(singletonLockHeld(dir, 'mac', hostname(), () => false), true, 'no pid');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

test('the Windows lock names a running instance while its lockfile exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'singleton-'));
  try {
    assert.equal(singletonLockHeld(dir, 'windows'), false);
    writeFileSync(join(dir, 'lockfile'), '');
    assert.equal(singletonLockHeld(dir, 'windows'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the free bytes of a userData not made yet are its nearest existing parent\'s', () => {
  const free = diskFreeBytes(join(tmpdir(), 'no-such-support-dir', 'electron'));
  assert.ok(free !== null && free > 0);
});

test('a later launch brings the running shell\'s main window forward, once the shell has started', async () => {
  const lock = fakeLocks(), first = fakeApp(), second = fakeApp();
  const options = (app: ReturnType<typeof fakeApp>, pid: number): SingleInstanceOptions => ({
    requestLock: lock('/s/one'), on: app.on, ready: app.ready, showMain: () => { app.shown += 1; }, pid, appPath: '/A.app', log: () => {},
    ...ROOMY,
  });
  assert.equal(singleInstance(options(first, 10)), true);
  assert.deepEqual(first.events(), ['second-instance', 'activate']);
  // Before the shell has started: shown after.
  first.emit('second-instance');
  await settle();
  assert.equal(first.shown, 0);
  first.start();
  await settle();
  assert.equal(first.shown, 1);
  first.emit('second-instance');
  first.emit('activate');
  await settle();
  assert.equal(first.shown, 3);
  // The shell that exits listens to nothing.
  assert.equal(singleInstance(options(second, 11)), false);
  assert.deepEqual(second.events(), []);
});
