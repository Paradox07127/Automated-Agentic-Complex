// agentd's supervision over fake agentd that are Node scripts.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { type ChildState, TIMING } from '../src/common/agentd.ts';
import { cliScript, hookScript } from '../src/common/onboarding.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { AgentdSupervisor, type SupervisorOptions } from '../src/main/agentd/supervisor.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushErrors, flushLogs, logPath } from '../src/main/log.ts';
import { opsContext, supervisor as fakeSupervisor } from './ops-context.ts';
import { settle, sleep, until } from './wait.ts';
import type { RestartWait } from '../../../protocol/ui-bridge/shell.mts';
import { coalescedRestart, cutOff, supervisorOps } from '../src/main/ops/supervisor.ts';

/** Appends its arguments to `launches`, answers /health with `health` on `--port`, and exits when its stdin ends (Windows' stop). */
const fakeAgentd = (launches: string, health: unknown) => String.raw`
require('node:fs').appendFileSync(${JSON.stringify(launches)}, process.argv.slice(2).join(' ') + '\n');
if (process.argv.includes('--reset-local-data')) {
  console.log('noise');
  console.log('{"done":true}');
  process.exit(0);
}
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('node:http').createServer((req, res) => res.writeHead(200).end(${JSON.stringify(JSON.stringify(health))})).listen(port, '127.0.0.1');
if (process.platform === 'win32') process.stdin.on('end', () => process.exit(0)).resume();
`;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

interface Agentd {
  dir: string;
  supervisor: AgentdSupervisor;
  /** The arguments of each launch. */
  launches(): string[];
  /** Saves config.json with `extra`. */
  save(extra: Record<string, unknown>): void;
  /** Overwrites config.json. */
  write(text: string): void;
  running(launches: number): Promise<void>;
}

async function withAgentd(run: (a: Agentd) => Promise<void>, o: { health?: unknown; body?: string; options?: Partial<SupervisorOptions> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentd-')), support = join(dir, 's');
  mkdirSync(support);
  const script = join(dir, 'agentd.cjs'), log = join(dir, 'launches'), configPath = join(dir, 'config.json');
  writeFileSync(script, o.body ?? fakeAgentd(log, o.health ?? { status: 'ok' }));
  const base = { characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], agentd_dir: dir, python: process.execPath,
    agentd_port: await freePort(), support_dir: support, agentd_state_dir: join(dir, 'state') };
  const write = (text: string) => writeFileSync(configPath, text), save = (extra: Record<string, unknown>) => write(JSON.stringify({ ...base, ...extra }));
  save({});
  const supervisor = new AgentdSupervisor({ config: loadConfig(configPath), serverScript: script, character: '', privacyConfigPath: configPath,
    reload: () => loadConfig(configPath), ...o.options });
  const launches = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  try {
    await run({ dir, supervisor, launches, save, write, running: async (n) =>
      assert.ok(await until(20, () => supervisor.state.kind === 'running' && launches().length === n), JSON.stringify([supervisor.state, launches().length])) });
  } finally {
    await supervisor.stop();
    await flushLogs();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('the shell goes by the config.json agentd last started with; a restart with an unreadable one leaves agentd running', async () => {
  await withAgentd(async ({ supervisor, launches, save, write, running }) => {
    supervisor.start();
    await running(1);
    save({ voice_provider: 'gsv_api' });
    await supervisor.restart();
    await running(2);
    assert.equal(supervisor.running.voiceProvider, 'gsv_api');
    const { pid } = supervisor;
    write('{');
    assert.equal(await supervisor.restart(), false, 'the marks of the restart end');
    await sleep(300);
    assert.deepEqual([supervisor.state.kind, supervisor.pid, launches().length], ['running', pid, 2]);
  });
});

test('agentd hears that config.json holds the shell\'s defaults at every launch until a save drops their mark, so it deletes nothing the user did not choose', async () => {
  await withAgentd(async ({ supervisor, launches, save, running }) => {
    save({ settings_defaulted: true });
    supervisor.start();
    await running(1);
    await supervisor.restart();
    await running(2);
    save({});
    await supervisor.restart();
    await running(3);
    assert.deepEqual(launches().map((l) => l.includes('--settings-defaulted')), [true, true, false]);
  });
});

test('local data is wiped while no agentd runs, by the launcher and state directory agentd starts with; a failed wipe or an unreadable config.json still starts agentd', async () => {
  await withAgentd(async ({ dir, supervisor, launches, write, running }) => {
    supervisor.start();
    await running(1);
    const [state, result] = await supervisor.whileStopped(async () => [supervisor.state.kind, await supervisor.resetLocalData()] as const);
    assert.equal(state, 'stopped');
    assert.deepEqual([result.status, result.last], [0, '{"done":true}']);
    assert.equal(launches()[1], `${launches()[0]} --reset-local-data`);
    assert.ok(launches()[1]!.includes(`--state-dir ${join(dir, 'state')} `));
    await running(3);
    await assert.rejects(supervisor.whileStopped(async () => { throw new Error('locked'); }), /locked/);
    await running(4);
    write('{');
    await supervisor.whileStopped(async () => {});
    await running(5);
  });
});

test('an agentd that ends on its own time-and-pid-stamped error: line fails with that code instead of backing off, also after an error it went on from', async () => {
  await withAgentd(async ({ supervisor }) => {
    supervisor.start();
    assert.ok(await until(20, () => supervisor.state.kind === 'failed' || supervisor.state.kind === 'backoff'), JSON.stringify(supervisor.state));
    assert.equal((supervisor.state as { code?: string }).code, 'local_data_newer_version');
  }, { body: String.raw`console.error('2026-12-03T22:00:00.000-05:00 pid=4242 Traceback (most recent call last):\nOSError: went on');
console.error('2026-12-03T22:00:00.000-05:00 pid=4242 error: local_data_newer_version: agentd.sqlite is from a newer version');
process.exit(2);` });
});

test('the log gives no unrelated last line as the cause of an agentd killed by a signal', { skip: process.platform === 'win32' && 'no signals' }, async () => {
  await withAgentd(async ({ dir, supervisor }) => {
    supervisor.start();
    assert.ok(await until(20, () => supervisor.state.kind === 'backoff'), JSON.stringify(supervisor.state));
    await flushLogs();
    const line = readFileSync(logPath(join(dir, 's'), 'companion'), 'utf8').split('\n').find((l) => l.includes('exit child=agentd'))!;
    assert.match(line, /signal=9 runtime=[\d.]+s$/);
  }, { body: String.raw`console.error('2026-12-03T22:00:00.000-05:00 pid=4242 WARNING voice: gsv restarts after exit');
process.kill(process.pid, 'SIGKILL');` });
});

test('a system sleep while agentd starts does not count as its start time, so it is not killed on waking', async (t) => {
  // The wall clock alone jumps, as in a sleep.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await withAgentd(async ({ dir, supervisor, launches }) => {
    supervisor.start();
    const log = logPath(join(dir, 's'), 'companion'), probed = () => existsSync(log) && readFileSync(log, 'utf8').includes('agentd stage=store');
    for (let i = 0; i < 1000 && !probed(); i += 1) await sleep(10);
    assert.ok(probed());
    t.mock.timers.setTime(Date.now() + 3600_000);
    await sleep(500);
    assert.deepEqual([supervisor.state.kind, launches().length], ['starting', 1]);
  }, { health: { status: 'starting', stage: 'store', degraded: [] } });
});

test('restarting during startup still brings agentd up, and a stop during a restart keeps it down', async () => {
  await withAgentd(async ({ supervisor, launches, running }) => {
    supervisor.start();
    await supervisor.restart();
    await running(1);
    assert.equal(supervisor.ready, true);
    const restarting = supervisor.restart();
    assert.equal(supervisor.ready, false, 'the renderer must not send the next character to the retiring process');
    await Promise.all([restarting, supervisor.stop()]);
    await sleep(500);
    assert.deepEqual([supervisor.state.kind, launches().length], ['stopped', 1]);
  });
});

test('<support>/bin holds the hook script from the first coding sessions on and the CLI from the first external access on, as the settings of other tools run them', async () => {
  await withAgentd(async ({ dir, supervisor, save, running }) => {
    const bin = join(dir, 's/bin'), platform = process.platform === 'win32' ? 'windows' : 'mac';
    const hook = hookScript('', [], '', platform).name, cli = cliScript('', [], '', '', platform).name;
    mkdirSync(bin);
    writeFileSync(join(bin, 'native-host'), 'kept');
    let launch = 0;
    for (const [plugins, scripts] of [[{}, []], [{ coding_sessions: true }, [hook]], [{ external_access: true }, [hook, cli]], [{}, [hook, cli]]] as const) {
      save({ plugins });
      await supervisor.restart();
      await running(++launch);
      assert.deepEqual(readdirSync(bin).sort(), ['native-host', ...scripts].sort());
      for (const name of scripts) assert.ok(readFileSync(join(bin, name), 'utf8').includes(process.execPath));
    }
    // Switched without a restart: agentd goes on.
    const pid = supervisor.pid!;
    supervisor.takeSwitches({ external_access: true, coding_sessions: true, screen_awareness: true });
    assert.deepEqual([readdirSync(bin).sort(), supervisor.pid], [['native-host', hook, cli].sort(), pid]);
    assert.deepEqual([supervisor.plugins.external_access, supervisor.plugins.screen_awareness], [true, false]);
    supervisor.takeVoice({ ...supervisor.running, voiceProvider: 'openai_speech', plugins: { ...supervisor.plugins, external_access: false } });
    assert.deepEqual([supervisor.running.voiceProvider, supervisor.plugins.external_access, supervisor.pid], ['openai_speech', true, pid]);
    // One that crashes reads config.json again, and the shell with it.
    save({ voice_provider: 'gsv_api', plugins: { screen_awareness: true } });
    supervisor.kill('test');
    await running(++launch);
    assert.deepEqual([supervisor.running.voiceProvider, supervisor.plugins.screen_awareness], ['gsv_api', true]);
  });
});

test('an agentd started again after a crash reaches the services config.json names now without the system proxy, and knows the app version', async () => {
  await withAgentd(async ({ supervisor, launches, save, running }) => {
    supervisor.start();
    await running(1);
    save({ services: { llm: { mode: 'url', url: 'http://10.0.0.6:8000/v1' } } });
    supervisor.kill('test');
    await running(2);
    assert.deepEqual(launches().map((line) => [line.split(' ')[0], line.split(/[ ,]/).includes('10.0.0.6')]), [['1.2.3', false], ['1.2.3', true]]);
  }, { options: { appVersion: '1.2.3', resolveProxy: async () => 'PROXY 127.0.0.1:1' }, body: String.raw`
require('node:fs').appendFileSync(require('node:path').join(__dirname, 'launches'), process.env.AAC_APP_VERSION + ' ' + process.env.NO_PROXY + '\n');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('node:http').createServer((req, res) => res.end('{"status":"ok"}')).listen(port, '127.0.0.1');
if (process.platform === 'win32') process.stdin.on('end', () => process.exit(0)).resume();` });
});

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

test('a port let go between the check and the look at who holds it starts agentd at once, with no word of another app', async () => {
  const states: string[] = [];
  await withAgentd(async ({ supervisor, running }) => {
    const check = mock.method(supervisor as unknown as { portAvailable(port: number): Promise<boolean> }, 'portAvailable');
    check.mock.mockImplementationOnce(async () => false);
    supervisor.start();
    await running(1);
    assert.ok(!states.includes('portInUse'), `${states}`);
  }, { options: { onStatus: (s) => { states.push(s.kind); } } });
});

test('an agentd that ignores the stop is killed after the grace, so the app can quit', async () => {
  await withAgentd(async ({ supervisor }) => {
    supervisor.start();
    assert.ok(await until(20, () => supervisor.state.kind === 'running'));
    const pid = supervisor.pid!;
    try {
      const quit = supervisor.stop().then(() => 'stopped');
      assert.equal(await Promise.race([quit, sleep(10_000)]), 'stopped');
      assert.ok(gone(pid));
    } finally {
      if (!gone(pid)) process.kill(pid, 'SIGKILL');
    }
  }, { body: String.raw`process.on('SIGTERM', () => {});
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('node:http').createServer((req, res) => res.end('{"status":"ok"}')).listen(port, '127.0.0.1');` });
});

test('an agentd that hangs while it starts is killed and started again', async () => {
  // The clock a hundred times as fast: 15 s without an answer pass in well under a second.
  const clock = Date.now, from = clock(), fast = mock.method(Date, 'now', () => from + (clock() - from) * 100);
  try {
    await withAgentd(async ({ supervisor }) => {
      supervisor.start();
      assert.ok(await until(5, () => supervisor.state.kind === 'backoff'), JSON.stringify(supervisor.state));
    }, { body: 'setInterval(() => {}, 1000);' });
  } finally {
    fast.mock.restore();
  }
});

/** Its first launch answers its n-th /health when the n-th letter of `replies` is `a` and never when it is `s`, the last letter
 *  standing for the rest, and stops when asked only while it answers; the next launches always do. */
const silentAgentd = (replies: string) => String.raw`
const { appendFileSync, existsSync } = require('node:fs'), at = (name) => require('node:path').join(__dirname, name);
const replies = existsSync(at('launches')) ? 'a' : ${JSON.stringify(replies)};
appendFileSync(at('launches'), process.argv.slice(2).join(' ') + '\n');
let n = 0, last = 'a';
const stop = () => { if (last === 'a') process.exit(0); };
process.on('SIGTERM', stop);
if (process.platform === 'win32') process.stdin.on('end', stop).resume();
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('node:http').createServer((req, res) => {
  last = replies[Math.min(n++, replies.length - 1)];
  appendFileSync(at('probes'), last);
  if (last === 'a') res.end('{"status":"ok"}');
}).listen(port, '127.0.0.1');`;

/** silentAgentd running, probed at 50 times the speed under a wall clock that stands still. `silence` waits for the next /health
 *  left unanswered and moves the clock by `seconds`, by default those a probe and the wait before it take; `ended` does so until
 *  the shell ends agentd. */
async function withSilentAgentd(replies: string, run: (a: Agentd & { states: ChildState[]; probes(): string; silence(seconds?: number): Promise<void>;
  ended(): Promise<void> }) => Promise<void>) {
  let now = Date.now(), seen = 0;
  const states: ChildState[] = [], clock = mock.method(Date, 'now', () => now);
  try {
    await withAgentd(async (a) => {
      Object.assign(a.supervisor, { scale: 0.02 });
      const probes = () => (existsSync(join(a.dir, 'probes')) ? readFileSync(join(a.dir, 'probes'), 'utf8') : '');
      a.supervisor.start();
      await a.running(1);
      const killed = () => readFileSync(logPath(join(a.dir, 's'), 'companion'), 'utf8').includes('KILL agentd reason=no_health_answer');
      const silence = async (seconds = 2 * TIMING.watchInterval) => {
        if (await until(3, () => killed() || probes().split('s').length - 1 > seen)) seen += 1;
        now += seconds * 1000;
      };
      await run({ ...a, states, probes, silence, ended: async () => {
        for (let i = 0; i < 10 && !killed(); i += 1) await silence();
        assert.ok(killed(), probes());
      } });
    }, { body: silentAgentd(replies), options: { onStatus: (s) => { states.push(s); } } });
  } finally {
    clock.mock.restore();
  }
}

test('an agentd that ran and then answers nothing for a minute while its process lives is ended and started again as after a crash', async () => {
  await withSilentAgentd('as', async ({ dir, supervisor, states, launches, running, silence, ended }) => {
    const pid = supervisor.pid!;
    // A clock set back takes no silence away.
    await silence(-600);
    await ended();
    await running(2);
    assert.ok(gone(pid));
    assert.deepEqual(states.map((s) => s.kind), ['starting', 'running', 'backoff', 'starting', 'running']);
    assert.equal((states[2] as { code?: string }).code, 'agentd_unresponsive');
    assert.equal(launches()[1], launches()[0]);
    await flushLogs();
    const [record, ...more] = readFileSync(join(dir, 's/logs/error.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual([record.component, record.code, more], ['agentd', 'agentd_unresponsive', []]);
    assert.match(record.message, /^no \/health answer for 60 s: s/);
  });
});

test('a busy agentd that misses two probes in a row again and again but answers between them is never ended', async () => {
  await withSilentAgentd('assassassa', async ({ supervisor, launches, probes, silence }) => {
    const { pid } = supervisor;
    for (let i = 0; i < 6; i += 1) await silence();
    assert.ok(await until(5, () => probes().length >= 11), probes());
    assert.deepEqual([supervisor.state.kind, supervisor.pid, launches().length], ['running', pid, 1]);
  });
});

test('a system sleep while agentd is silent gives it the whole minute again after the wake', async () => {
  await withSilentAgentd('assssa', async ({ supervisor, launches, probes, silence }) => {
    const { pid } = supervisor;
    for (const seconds of [undefined, 3600, undefined, undefined]) await silence(seconds);
    assert.ok(await until(5, () => probes().length >= 7), probes());
    assert.deepEqual([supervisor.state.kind, supervisor.pid, launches().length], ['running', pid, 1]);
  });
});

test('a stop while a silent agentd is being ended leaves it stopped', async () => {
  await withSilentAgentd('as', async ({ supervisor, states, launches, ended }) => {
    const pid = supervisor.pid!;
    Object.assign(supervisor, { grace: 50 });
    await ended();
    assert.deepEqual([supervisor.state.kind, supervisor.ready, gone(pid)], ['running', false, false]);
    await supervisor.stop();
    assert.ok(gone(pid));
    await sleep(300);
    assert.deepEqual([states.map((s) => s.kind), launches().length], [['starting', 'running', 'stopped'], 1]);
  });
});

test('nothing starts agentd while its local data is being deleted', async () => {
  await withAgentd(async ({ supervisor, launches, running }) => {
    supervisor.start();
    await running(1);
    const during = await supervisor.whileStopped(async () => {
      supervisor.start();
      await sleep(500);
      return [supervisor.state.kind, launches().length];
    });
    assert.deepEqual(during, ['stopped', 1]);
  });
});

test('on Windows, where agentd is stopped by closing its stdin, a stdin that breaks as agentd exits does not end the shell', async () => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...real, value: 'win32' });
  try {
    await withAgentd(async ({ supervisor, running }) => {
      supervisor.start();
      await running(1);
      // The error Windows' pipe gives, which no real pipe gives here; without a listener it is thrown.
      const { child } = supervisor as unknown as { child: ChildProcess };
      assert.doesNotThrow(() => child.stdin!.emit('error', new Error('write EPIPE')));
      child.kill();
    });
  } finally {
    Object.defineProperty(process, 'platform', real);
  }
});

test('a page that asks for a restart hears once the new agentd runs, and hears of one that does not start', async () => {
  await withAgentd(async ({ dir, supervisor, launches, save, running }) => {
    supervisor.start();
    await running(1);
    const restart = () => supervisorOps(opsContext(dir, { supervisor: fakeSupervisor({ state: () => supervisor.state, pid: () => supervisor.pid,
      restart: () => void supervisor.restart() }) }))['supervisor.restart']!(['agentd'], undefined as never);
    const before = supervisor.pid;
    await restart();
    assert.deepEqual([supervisor.state.kind, launches().length], ['running', 2]);
    assert.notEqual(supervisor.pid, before);
    save({ python: join(dir, 'gone') });
    await assert.rejects(async () => restart());
  });
});

test('switches turned one after another restart the backend once, 0.3 s after the last, and the pages name them until it runs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runs: boolean[] = [];
  let shown: string[] = [];
  const { restartSoon, over } = coalescedRestart((full) => runs.push(full), async () => [], (what) => { shown = what; });
  for (const id of ['plugins.voice', 'kernel', 'kernel']) {
    restartSoon([id]);
    t.mock.timers.tick(250);
  }
  // The start before this one is over.
  over('running');
  assert.deepEqual([runs, shown], [[], ['plugins.voice', 'kernel']]);
  t.mock.timers.tick(50);
  await settle();
  over('starting');
  assert.deepEqual([runs, shown], [[false], ['plugins.voice', 'kernel']]);
  over('portInUse');
  assert.deepEqual([runs, shown], [[false], []]);
});

test('a restart for a saved switch waits for a task, says so, and comes once it ended or at once when asked for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let found: RestartWait[] = ['task'], runs = 0, shown: unknown[] = [];
  const { restart, restartSoon, over } = coalescedRestart(() => { runs += 1; }, async () => found, (...now) => { shown = now; });
  const pass = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  restartSoon(['plugins.voice']);
  await pass(300);
  await pass(1000);
  // agentd crashed and runs again.
  over('running');
  assert.deepEqual([runs, shown], [0, [['plugins.voice'], ['task']]]);
  found = [];
  await pass(1000);
  assert.deepEqual([runs, shown], [1, [['plugins.voice'], []]]);
  over('running');
  found = ['reply'];
  restartSoon(['kernel']);
  await pass(300);
  restart();
  await pass(1000);
  assert.deepEqual([runs, shown], [2, [['kernel'], []]]);
});

test('a restart waits for an agentd too busy to say what it does, for 5 questions, and not for one that is gone', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentd-')), runtime = join(dir, 'ui-runtime.json');
  const server = createServer((socket) => { socket.on('error', () => {}).resume(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(runtime, JSON.stringify({ base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, ui_token: 'token' }));
  t.after(() => { server.close(); rmSync(dir, { recursive: true }); });
  const agentd = new AgentdClient(runtime, 0.05);
  assert.deepEqual(await cutOff(agentd), ['service']);
  await new Promise((resolve) => server.close(resolve));
  assert.deepEqual(await cutOff(agentd), []);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let found: RestartWait[] = ['service'], runs = 0, shown: unknown[] = [];
  const { restartSoon } = coalescedRestart(() => { runs += 1; }, async () => found, (...now) => { shown = now; });
  const pass = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  restartSoon(['plugins.voice']);
  await pass(300);
  for (let i = 0; i < 3; i++) await pass(1000);
  assert.deepEqual([runs, shown], [0, [['plugins.voice'], ['service']]]);
  found = ['task'];
  await pass(1000);
  found = ['service'];
  for (let i = 0; i < 4; i++) await pass(1000);
  assert.equal(runs, 0, 'it answered meanwhile');
  await pass(1000);
  assert.equal(runs, 1, 'it hangs');
});

test('a VPN switched on while agentd runs gives it the new proxy once, and a proxy that stays the same is never sent', async () => {
  let resolved = 'DIRECT';
  const put: Record<string, string>[] = [];
  await withAgentd(async ({ supervisor, running }) => {
    (supervisor as unknown as { scale: number }).scale = 0.001;
    supervisor.start();
    await running(1);
    await sleep(200);
    assert.equal(put.length, 0);
    resolved = 'PROXY 127.0.0.1:7890';
    assert.ok(await until(5, () => put.length > 0));
    await sleep(200);
    assert.deepEqual([put.length, put[0]!.HTTPS_PROXY, put[0]!.NO_PROXY!.includes('127.0.0.1')], [1, 'http://127.0.0.1:7890', true]);
  }, { options: { resolveProxy: async () => resolved, putProxies: async (proxies) => { put.push(proxies); return true; } } });
});

test('a launch that fails before agentd runs is over, not coming, and is tried again', async () => {
  let asked = 0;
  const states: [string, boolean][] = [];
  await withAgentd(async ({ supervisor, running }) => {
    (supervisor as unknown as { scale: number }).scale = 0.1;
    supervisor['options'].onStatus = (state) => states.push([state.kind, supervisor.coming]);
    supervisor.start();
    await running(1);
    assert.deepEqual(states.slice(0, 2), [['backoff', false], ['starting', true]]);
  }, { options: { resolveProxy: async () => { if (asked++ === 0) throw new Error('no network service'); return 'DIRECT'; } } });
});

test('an agentd that recorded why it did not start is not recorded again, one that died without a word is', async () => {
  const place = { type: 'json.decoder.JSONDecodeError', at: ['brain/characters.py:170:0', 'server.py:24:0'] };
  for (const [note, records] of [['(in agentd-error.jsonl)', []], ['', [['agentd_exit', [place]]]]] as const) {
    const lines = ['Traceback (most recent call last):', '  File "/a/jane/agentd/server.py", line 24, in <module>', '    main()', String.raw`  File "C:\a\agentd\brain\characters.py", line 170, in startup`,
      '  File "/usr/lib/json/decoder.py", line 3, in decode', 'json.decoder.JSONDecodeError: jane', note].filter(Boolean).map((l) => `2026-01-01T00:00:00 pid=1 ${l}`);
    const body = `console.error(${JSON.stringify(lines.join('\n'))}); process.exit(1);`;
    await withAgentd(async ({ dir, supervisor }) => {
      supervisor.start();
      assert.ok(await until(20, () => supervisor.state.kind === 'backoff' || supervisor.state.kind === 'failed'));
      flushErrors();
      await flushLogs();
      const path = join(dir, 's/logs/error.jsonl'), text = existsSync(path) ? readFileSync(path, 'utf8') : '';
      assert.deepEqual([...new Set(text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { code: string; errors: object[] }).map((r) => JSON.stringify([r.code, r.errors])))], records.map((r) => JSON.stringify(r)));
    }, { body });
  }
});
