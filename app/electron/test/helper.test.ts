// The C12 platform helper's supervision (src/main/helper/) over a fake helper in Node, and one handshake with the real
// macOS ac-helper when app/helpers/mac has been built.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { type ChildState, stateText } from '../src/common/agentd.ts';
import { opsOf } from '../src/main/helper/client.ts';
import { HelperSupervisor } from '../src/main/helper/supervisor.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { flushLogs } from '../src/main/log.ts';
import { helperExecutable, usesSenseVoice } from '../src/main/platform/index.ts';
import { actionsOn, watchActions } from '../src/main/stream/activity.ts';
import { sleep, until } from './wait.ts';

/**
 * A helper that speaks C12 enough for the supervisor: screens.list answers, windows.list never does, apps.running
 * exits 1, handles cancellation and shutdown. `mode`: mismatch (exit 3 on hello), short (lists two ops), stubborn (ignores shutdown and SIGTERM).
 */
const FAKE = String.raw`
const fs = require('node:fs');
const [launches, received, mode] = process.argv.slice(2);
const refuse = new Set(mode === 'refuseReplay' && fs.existsSync(launches) ? ['workspace.watch', 'input.actions'] : []);
fs.appendFileSync(launches, process.pid + '\n');
if (mode === 'stubborn') process.on('SIGTERM', () => {});
const send = (m) => process.stdout.write(JSON.stringify({ v: 1, ...m }) + '\n');
const running = new Set();
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let n = buffer.indexOf('\n'); n !== -1; n = buffer.indexOf('\n')) {
    const line = buffer.slice(0, n);
    buffer = buffer.slice(n + 1);
    fs.appendFileSync(received, line + '\n');
    const { id, op, params } = JSON.parse(line);
    if (op === 'hello') {
      if (mode === 'mismatch') { send({ id, ok: false, error: { code: 'protocol_mismatch', message: 'no' } }); process.exit(3); }
      send({ id, ok: true, result: { protocol: 1, platform: 'macos', os_version: 'x', arch: 'arm64',
        pid: process.pid, ops: mode === 'short' ? ['hello', 'shutdown'] : ${JSON.stringify(opsOf('macos'))}, events: [],
        models: process.env.AC_HELPER_MODELS_DIR } });
    } else if (op === 'screens.list') send({ id, ok: true, result: { screens: [] } });
    else if (op === 'windows.list') running.add(id);
    else if (op === 'apps.running') process.exit(1);
    else if (op === 'ax.watch' && params.pid === 999) send({ id, ok: false, error: { code: 'process_gone', message: 'gone' } });
    else if (op === 'ax.watch' && params.pid > 999) send({ id, ok: false, error: { code: 'internal', message: 'UI Automation did not take the event handlers' + (params.pid === 1000 ? ' in time' : ' (hr=0x80040201)') } });
    else if (op === 'ptt.register') send({ id, ok: true, result: { registered: true } });
    else if (op === 'ax.watch') send({ id, ok: true, result: { watching: params.pid != null, pid: params.pid ?? null } });
    else if (refuse.delete(op)) send({ id, ok: false, error: { code: 'permission_denied', message: 'unavailable' } });
    else if (op.endsWith('.watch') || op === 'input.actions') send({ id, ok: true, result: { watching: params.enabled === true } });
    else if (op === 'cancel') {
      const was = running.delete(params.target);
      if (was) send({ id: params.target, ok: false, error: { code: 'cancelled', message: 'cancelled' } });
      send({ id, ok: true, result: { cancelled: was } });
    } else if (op === 'shutdown' && mode !== 'stubborn') {
      for (const target of running) send({ id: target, ok: false, error: { code: 'cancelled', message: 'shutting down' } });
      send({ id, ok: true, result: {} });
      process.exit(0);
    }
  }
});
process.stdin.on('end', () => { if (mode !== 'stubborn') process.exit(0); });
`;

function setup(mode = '', timeScale = 0.1, requestTimeScale = 1, ownPids?: () => number[]) {
  const dir = mkdtempSync(join(tmpdir(), 'h-')), support = join(dir, 's');
  const script = join(dir, 'fake.cjs'), launches = join(dir, 'launches'), received = join(dir, 'received');
  writeFileSync(script, FAKE);
  const states: string[] = [];
  // The helper is this Node running the script, on every platform.
  const helper = new HelperSupervisor({ executable: process.execPath, prefix: [script, launches, received, mode], supportDir: support,
    agentdStateDir: join(dir, 'agentd'), clientVersion: 'test', timeScale, requestTimeScale, ownPids, onStatus: (s: ChildState) => states.push(stateText(s)) });
  const lines = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []);
  return {
    dir, helper, states, launches: () => lines(launches).length,
    received: () => lines(received).map((l) => JSON.parse(l) as { id: number; op: string; params: Record<string, unknown> }),
    /** error.jsonl's. */
    records: async () => {
      await flushLogs();
      return lines(join(support, 'logs', 'error.jsonl')).map((l) => JSON.parse(l));
    },
    done: async () => {
      await helper.stop();
      await flushLogs();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a request without an answer in time is helper_timeout and cancelled; three in a row end the helper as stuck', async () => {
  const s = setup('', 0.1, 0.1);
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    for (let n = 0; n < 2; n++) {
      const reply = await s.helper.request('windows.list');
      assert.equal(reply.ok ? '' : reply.error.code, 'helper_timeout');
    }
    assert.ok(await until(5, () => s.received().filter((r) => r.op === 'cancel').length === 2));
    assert.equal(s.helper.state.kind, 'running');
    await s.helper.request('windows.list');
    assert.ok(await until(10, () => s.launches() === 2 && s.helper.state.kind === 'running'), s.states.join(' '));
    const [{ code, cause, req, exit }, ...more] = await s.records();
    assert.deepEqual([code, cause, req, exit, more], ['helper_exit', 'timed_out', 'windows.list', undefined, []]);
  } finally {
    await s.done();
  }
});

test('a watch that the system refused and one that it did not answer in time are two records, each with its reason', async () => {
  const s = setup();
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    for (const pid of [1000, 1001]) await s.helper.request('ax.watch', { pid, notifications: [] });
    assert.deepEqual((await s.records()).map((r) => [r.code, r.req, r.cause, r.errno]),
      [['part_failed', 'ax.watch', 'timed_out', undefined], ['part_failed', 'ax.watch', 'internal', 'HR_80040201']]);
  } finally {
    await s.done();
  }
});

test('an aborted request is cancelled at the helper at once and settles with its own answer', async () => {
  const s = setup('', 1);
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    const abort = new AbortController();
    const reply = s.helper.request('windows.list', {}, abort.signal);
    assert.ok(await until(5, () => s.received().some((r) => r.op === 'windows.list')));
    abort.abort();
    const r = await reply;
    assert.equal(r.ok ? '' : r.error.code, 'cancelled');
  } finally {
    await s.done();
  }
});

test('a crash fails the requests in flight with helper_exited and restarts after 1, then 2 s', async () => {
  const s = setup();
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    const pending = s.helper.request('windows.list');
    const crash = await s.helper.request('apps.running');
    assert.equal(crash.ok ? '' : crash.error.code, 'helper_exited');
    const reply = await pending;
    assert.equal(reply.ok ? '' : reply.error.code, 'helper_exited');
    assert.ok(await until(10, () => s.launches() === 2 && s.helper.state.kind === 'running'));
    await s.helper.request('apps.running');
    assert.ok(await until(10, () => s.launches() === 3 && s.helper.state.kind === 'running'));
    assert.deepEqual(s.states.filter((x) => x.startsWith('backoff')), ['backoff(1)', 'backoff(2)']);
  } finally {
    await s.done();
  }
});

test('a restart replays watches before running and the next subscriber retries a refused replay', async () => {
  // The real timeouts: at 0.1 a replayed ax.watch has 200 ms, and a loaded machine answers later, which adds a cancel.
  const s = setup('refuseReplay', 1), workspace = new WorkspaceWatch(s.helper);
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    await workspace.ensure();
    await watchActions(s.helper, 'timeline', true);
    assert.ok(actionsOn(s.helper));
    const watches = [
      ['presence.watch', { enabled: true }], ['presence.watch', { enabled: false }],
      ['ax.watch', { pid: 702, notifications: ['focus'] }],
      ['ax.watch', { pid: 703, notifications: ['focus', 'value'] }],
      ['ax.watch', { pid: 999, notifications: ['focus'] }],
      ['ptt.register', { combo: 'right_option' }],
    ] as const;
    for (const [op, params] of watches) await s.helper.request(op, params);
    const before = s.received().length;
    await s.helper.request('apps.running');
    assert.ok(await until(10, () => s.launches() === 2 && s.helper.state.kind === 'running'), s.states.join(' '));
    await s.helper.request('screens.list');
    assert.deepEqual(s.received().slice(before + 1).map((r) => [r.op, r.params]), [
      ['hello', { protocol: 1, client: 'electron', client_version: 'test' }],
      ['workspace.watch', { enabled: true }],
      ['input.actions', { enabled: true }],
      ['ax.watch', { pid: 703, notifications: ['focus', 'value'] }],
      ['screens.list', {}],
    ]);
    const afterReplay = actionsOn(s.helper);
    const retry = s.received().length;
    await watchActions(s.helper, 'live', true);
    await workspace.ensure();
    assert.deepEqual([afterReplay, s.received().slice(retry).map((r) => r.op), actionsOn(s.helper)],
      [false, ['input.actions', 'workspace.watch'], true], 'both refused watches must reach the replacement helper again');
  } finally {
    await s.done();
  }
});

test('a watch that one replacement helper refuses is asked of the next one', async () => {
  const s = setup('refuseReplay', 1);
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    await s.helper.request('workspace.watch', { enabled: true });
    for (const launches of [2, 3]) {
      const before = s.received().length;
      await s.helper.request('apps.running');
      assert.ok(await until(10, () => s.launches() === launches && s.helper.state.kind === 'running'), s.states.join(' '));
      await s.helper.request('screens.list');
      assert.deepEqual(s.received().slice(before + 1).map((r) => r.op), ['hello', 'workspace.watch', 'screens.list']);
    }
  } finally {
    await s.done();
  }
});

test('a watch the replacement helper refuses is asked of it again, unless it was stopped since', async () => {
  const s = setup('refuseReplay', 0.01);
  const asked = (from: number) => s.received().slice(from).map((r) => [r.op, r.params.enabled]);
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    await s.helper.request('workspace.watch', { enabled: true });
    await s.helper.request('input.actions', { enabled: true });
    const before = s.received().length;
    await s.helper.request('apps.running');
    assert.ok(await until(10, () => s.launches() === 2 && s.helper.state.kind === 'running'), s.states.join(' '));
    await s.helper.request('input.actions', { enabled: false });
    const all = [['workspace.watch', true], ['input.actions', true], ['input.actions', false], ['workspace.watch', true]];
    await until(5, () => asked(before + 2).length >= all.length);
    await sleep(700);
    assert.deepEqual(asked(before + 2), all);
  } finally {
    await s.done();
  }
});

test('a new renderer process joins the input watch in effect once: a click on her is not one on another app', async () => {
  let own = [11];
  const s = setup('', 1, 1, () => own);
  const watched = () => s.received().filter((r) => r.op === 'input.watch').map((r) => r.params.own_pids as number[]);
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    await s.helper.request('input.watch', { enabled: true });
    s.helper.ownPidsChanged();
    own = [11, 12];
    s.helper.ownPidsChanged();
    s.helper.ownPidsChanged();
    await s.helper.request('screens.list');
    assert.deepEqual(watched().map((pids) => pids.filter((pid) => pid !== s.helper.pid)), [[11], [11, 12]]);
  } finally {
    await s.done();
  }
});

test('input.watch is on while any watcher wants it, also after a restart, and asks for presses alone while the mouse watcher is the only one', async () => {
  const s = setup();
  const watches = () => s.received().filter((r) => r.op === 'input.watch').map((r) => (r.params.presses_only ? 'presses' : r.params.enabled));
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    await s.helper.request('input.watch', { enabled: true }, undefined, 'mouse');
    await s.helper.request('input.watch', { enabled: true }, undefined, 'control');
    await s.helper.request('input.watch', { enabled: true, escape: true }, undefined, 'live');
    assert.equal((await s.helper.request('input.watch', { enabled: false }, undefined, 'live')).ok, true);
    assert.deepEqual(watches(), ['presses', true, true]);
    await s.helper.request('input.watch', { enabled: false }, undefined, 'control');
    assert.deepEqual(watches(), ['presses', true, true, 'presses']);
    await s.helper.request('apps.running');
    assert.ok(await until(10, () => s.launches() === 2 && s.helper.state.kind === 'running'), s.states.join(' '));
    await until(2, () => watches().length === 5);
    assert.deepEqual(watches().slice(4), ['presses']);
    await s.helper.request('input.watch', { enabled: false }, undefined, 'mouse');
    assert.deepEqual(watches().slice(5), [false]);
  } finally {
    await s.done();
  }
});

test('a Mac before macOS 26 recognises with SenseVoice as Windows does, and starts its helper without speech.fetch', () => {
  assert.deepEqual(['speech.model', 'speech.fetch', 'mic.start', 'mic.pause', 'mic.stop'].filter((op) => !opsOf('macos').includes(op)), ['speech.fetch']);
  assert.deepEqual([usesSenseVoice('15.7.2', 'mac'), usesSenseVoice('26.0', 'mac'), usesSenseVoice('10.0.19045', 'windows')], [true, false, true]);
});

test('the helper looks for the speech model where the agentd of this support directory downloads it', async () => {
  const s = setup();
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    assert.equal(s.helper.hello!.models, join(s.dir, 'voice-models'));
  } finally {
    await s.done();
  }
});

for (const mode of ['mismatch', 'short']) test(`a helper of another version (${mode}) is a failure without a restart`, async () => {
  const s = setup(mode);
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'failed'), s.states.join(' '));
    await sleep(500);
    assert.deepEqual([s.launches(), s.helper.state.kind], [1, 'failed']);
    assert.deepEqual((await s.records()).map((r) => [r.code, r.cause]), [['helper_exit', 'version_mismatch']]);
  } finally {
    await s.done();
  }
});

test('a helper that ignores shutdown and SIGTERM is killed after the two graces', async () => {
  const s = setup('stubborn');
  try {
    s.helper.start();
    assert.ok(await until(10, () => s.helper.state.kind === 'running'));
    const began = performance.now();
    await s.helper.stop();
    const took = (performance.now() - began) / 1000;
    assert.ok(took < 5, `${took}`);
    assert.equal(s.helper.state.kind, 'stopped');
  } finally {
    await s.done();
  }
});

const REAL = resolve(import.meta.dirname, '../..', 'helpers/mac/.build/release/ac-helper');
const REAL_MAC_HELPER = process.platform !== 'darwin' ? 'the macOS helper runs on macOS only'
  : !existsSync(REAL) ? `no ac-helper at ${REAL}; the helper-mac gate suite (Tests/gate.sh) builds it` : false;
test('the real macOS helper: hello, screens.list, shutdown', { skip: REAL_MAC_HELPER }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'h-')), support = join(dir, 's');
  const helper = new HelperSupervisor({ executable: helperExecutable(resolve(import.meta.dirname, '../..'), 'mac'), supportDir: support,
    agentdStateDir: join(dir, 'agentd'), clientVersion: 'test' });
  try {
    helper.start();
    assert.ok(await until(10, () => helper.state.kind === 'running'), stateText(helper.state));
    const hello = helper.hello!;
    assert.equal(hello.platform, 'macos');
    assert.equal(hello.pid, helper.pid);
    assert.ok((hello.ops as string[]).includes('screens.list'));
    const screens = await helper.request('screens.list');
    assert.ok(screens.ok && Array.isArray(screens.result.screens) && screens.result.screens.length > 0);
  } finally {
    await helper.stop();
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  }
});
