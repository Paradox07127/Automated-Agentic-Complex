// The renderer's supervision (src/main/renderer/supervisor.ts) over small Node scripts, and the host link
// (src/main/renderer/link.ts) and avatar ops against an in-test avatar on a temp socket or named pipe.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { Backoff, type ChildState, crashState, restartDelay, stateText, rendererExit } from '../src/common/agentd.ts';
import { handle } from '../src/common/bridge.ts';
import { type Failure, WATCHDOG } from '../src/common/c3.ts';
import type { Config } from '../src/common/config.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdSupervisor } from '../src/main/agentd/supervisor.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { avatarOps } from '../src/main/ops/avatar.ts';
import { supervisorOps } from '../src/main/ops/supervisor.ts';
import { HostLink, type LinkEvent } from '../src/main/renderer/link.ts';
import { rendererArguments, type RendererLink, RendererSupervisor } from '../src/main/renderer/supervisor.ts';
import { captureMode } from '../src/common/settings.ts';
import { FakeAvatar, linkEnd } from './fake-avatar.ts';
import { opsContext, supervisor as fakeSupervisor } from './ops-context.ts';
import { sleep, until } from './wait.ts';

/** A fake renderer: a Node script that appends its pid and arguments to `launches`, then runs `body` (JavaScript). */
const fakeRenderer = (launches: string, body: string) =>
  `import { appendFileSync, renameSync, writeFileSync } from 'node:fs';\n`
  + `appendFileSync(${JSON.stringify(launches)}, \`\${process.pid} \${process.argv.slice(2).join(' ')}\\n\`);\n${body}\n`;
/** Keeps a fake renderer running until it is killed. */
const STAY = 'setInterval(() => {}, 1000);';

/** A temp support dir and config.json whose avatar_executable is this Node, which the supervisor gives `prefix` (the fake renderer). */
function setup(body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'r-')), support = join(dir, 's');
  mkdirSync(support);
  const script = join(dir, 'avatar.mjs'), launches = join(dir, 'launches');
  writeFileSync(script, fakeRenderer(launches, body));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], avatar_executable: process.execPath, agentd_dir: dir,
    python: '/usr/bin/false', agentd_port: 1, support_dir: support, agentd_state_dir: join(dir, 'state') }));
  const config = loadConfig(configPath);
  const states: string[] = [];
  const count = () => (existsSync(launches) ? readFileSync(launches, 'utf8').split('\n').filter(Boolean).length : 0);
  const prefix = [script];
  const supervisor = (timeScale = 0.01, startupTimeScale = 1) => new RendererSupervisor({ config, settings: () => ({}), state: () => ({}), platform: 'mac',
    character: () => 'aster', link: fakeLink(dir).link, captureDir: join(dir, 'captures'), timeScale, startupTimeScale, prefix,
    onStatus: (s: ChildState) => states.push(stateText(s)) });
  return { dir, config, states, count, supervisor, prefix, done: async () => {
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  } };
}

test('on Windows the renderer hides on a screen capture only where the setting says so; a switch saved on or off before still counts', async () => {
  const s = setup('');
  try {
    const value = (settings: Record<string, unknown>) => {
      const args = rendererArguments({ config: s.config, character: 'aster', parentPid: 42, socketPath: '/x', captureDir: '/p', settings,
        state: {}, platform: 'windows' });
      return args[args.indexOf('--agentic-complex-hide-on-screen-capture') + 1];
    };
    assert.deepEqual([value({}), value({ hide_on_screen_capture: true }), value({ hide_on_screen_capture: false }), value({ hide_on_screen_capture: 'together' }), value({ hide_on_screen_capture: 'never' })], ['0', '1', '0', '0', '0']);
    assert.deepEqual([true, false, 'together'].map((hide_on_screen_capture) => captureMode({ hide_on_screen_capture }, 'mac')), ['always', 'never', 'never']);
  } finally {
    await s.done();
  }
});

test('a restart starts her with the new config when she is hidden and shown again just before or after it', async () => {
  for (const restartFirst of [true, false]) {
    const s = setup(STAY), launched: Config[] = [];
    const next = { ...s.config, characters: [{ ...s.config.characters[0]!, name: '示例乙' }] };
    class Recorded extends RendererSupervisor {
      protected override launch(...args: [executable: string, args: string[]]) {
        launched.push(this.config);
        return super.launch(...args);
      }
    }
    const r = new Recorded({ config: s.config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster', link: fakeLink(s.dir).link,
      captureDir: s.dir, prefix: s.prefix, reload: () => next });
    try {
      r.start();
      assert.ok(await until(5, () => s.count() === 1));
      const toggle = () => { r.setEnabled(false); r.setEnabled(true); };
      if (!restartFirst) toggle();
      const restarted = r.restart();
      if (restartFirst) toggle();
      await restarted;
      assert.ok(await until(5, () => s.count() === 2));
      assert.deepEqual(launched, [s.config, next]);
    } finally {
      await r.stop();
      await s.done();
    }
  }
});

test('a page that asks for a restart of her hears once she runs again, and hears no success while she is hidden', async () => {
  const s = setup(STAY), r = s.supervisor(1);
  const restart = () => supervisorOps(opsContext(s.dir, { supervisor: fakeSupervisor({ avatar: () => r.state, avatarPid: () => r.pid, restartAvatar: () => void r.restart() }) }))['supervisor.restart']!(['avatar'], undefined as never);
  try {
    r.start();
    assert.ok(await until(5, () => s.count() === 1));
    const first = r.pid;
    await restart();
    assert.ok(r.state.kind === 'running' && r.pid !== undefined && r.pid !== first, `${first} -> ${r.pid}, ${r.state.kind}`);
    // The new process counts once its script runs, after its spawn.
    assert.ok(await until(5, () => s.count() === 2));
    r.setEnabled(false);
    await assert.rejects(async () => restart(), { code: 'op_failed' });
    assert.ok(await until(5, () => r.state.kind === 'stopped'));
    await assert.rejects(async () => restart(), { code: 'op_failed' });
    assert.equal(s.count(), 2);
  } finally {
    await r.stop();
    await s.done();
  }
});

/** A RendererLink that is listening and hears no hello but `hello(pid)`; `failures` gets each rendererFailed. */
function fakeLink(dir: string, over: Partial<RendererLink> = {}) {
  const failures: [string, Failure][] = [], listeners = new Set<(e: LinkEvent) => void>();
  const link: RendererLink = { listening: true, startFailure: null, path: join(dir, 'avatar.sock'),
    on: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    sendQuit: () => false, rendererFailed: (character, failure) => { failures.push([character, failure]); }, rendererStarted: () => {},
    rendererStopped: () => {}, ...over };
  const hello = (pid: number) => {
    for (const l of listeners) l({ kind: 'hello', hello: { v: 1, type: 'hello', role: 'avatar', pid, protocol: 3, capabilities: [] } });
  };
  return { link, failures, hello };
}

test('a renderer that cannot start says why in its error line: the user and the link are told once, whether or not it starts again', async () => {
  const failure = { code: 'expression_mapping_unadaptable', detail: 'player core: Unadaptable original expression mapping' };
  const reason = '角色包的表情设置与当前版本的应用不兼容';
  for (const status of [78, 1]) {
    const s = setup(`process.stderr.write('error: ${failure.code}: ${failure.detail}\\n', () => process.exit(${status}));`);
    const { link, failures } = fakeLink(s.dir), told: unknown[] = [], states: ChildState[] = [];
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster', link,
      captureDir: s.dir, prefix: s.prefix, onFailed: (why) => told.push(why), onStatus: (x) => states.push(x) });
    try {
      r.start();
      assert.ok(await until(5, () => failures.length > 0), `status ${status}`);
      assert.deepEqual([told, failures], [[reason], [['aster', failure]]], `status ${status}`);
      const last = states.at(-1)!;
      assert.equal(last.kind, status === 78 ? 'failed' : 'backoff');
      assert.deepEqual({ code: (last as Failure).code, detail: (last as Failure).detail }, failure);
    } finally {
      await r.stop();
      await s.done();
    }
  }
});

test('two restarts at once start one renderer; after stop, the shell\'s quit, none runs and nothing launches one again', async () => {
  const s = setup(STAY);
  const pids = () => (existsSync(join(s.dir, 'launches')) ? readFileSync(join(s.dir, 'launches'), 'utf8') : '')
    .split('\n').filter(Boolean).map((line) => Number(line.split(' ')[0]));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const r = s.supervisor(1);
    r.start();
    assert.ok(await until(5, () => s.count() === 1));
    await Promise.all([r.restart(), r.restart()]);
    assert.ok(await until(5, () => s.count() >= 2), `launches after restart: ${s.count()}`);
    await r.stop();
    assert.deepEqual(pids().filter(alive), [], `alive after stop() ${pids().filter(alive).length}`);
    await r.restart();
    r.startIfStopped();
    await sleep(300);
    assert.deepEqual([r.state.kind, s.count()], ['stopped', 2]);
  } finally {
    for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL');
    await s.done();
  }
});

test('at quit she gets the quit message and the time to end by herself, not a signal', async () => {
  // She sees the message as a file beside her script, and takes a moment to save.
  const s = setup(`import { existsSync } from 'node:fs';
const beside = (name) => new URL(name, import.meta.url);
setInterval(() => { if (existsSync(beside('quit'))) setTimeout(() => { writeFileSync(beside('saved'), ''); process.exit(0); }, 100); }, 20);`);
  const { link } = fakeLink(s.dir, { sendQuit: () => { writeFileSync(join(s.dir, 'quit'), ''); return true; } });
  const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster', link,
    captureDir: s.dir, prefix: s.prefix });
  try {
    r.start();
    assert.ok(await until(5, () => s.count() === 1));
    await r.stop();
    assert.ok(existsSync(join(s.dir, 'saved')));
  } finally {
    await r.stop();
    await s.done();
  }
});

test('a renderer starting after a crash waits for the service to replace the old event address', async () => {
  const s = setup(STAY), r = s.supervisor(1);
  try {
    mkdirSync(s.config.agentdStateDir, { recursive: true });
    const events = join(s.config.agentdStateDir, 'events-runtime.json');
    writeFileSync(events, 'previous run');
    r.start(true);
    assert.equal(r.pid, undefined);
    writeFileSync(events, 'current run');
    r.startIfStopped();
    assert.ok(await until(5, () => s.count() === 1));
  } finally {
    await r.stop();
    await s.done();
  }
});

test('after a kill she appears though agentd cannot start, whether it fails before or after she is asked for', async (t) => {
  const holder = createServer();
  t.after(() => holder.close());
  await new Promise<void>((resolve) => { holder.listen(0, '127.0.0.1', resolve); });
  const { port } = holder.address() as { port: number };
  // Its port is taken, its Python is missing, or it ends at once and is tried again.
  for (const [failure, python] of [['portInUse', process.execPath], ['failed', '/nonexistent/python'], ['backoff', process.execPath]] as const) {
    if (failure !== 'portInUse') holder.close();
    for (const first of ['agentd', 'renderer']) {
      const s = setup(STAY), r = s.supervisor(1);
      mkdirSync(s.config.agentdStateDir, { recursive: true });
      writeFileSync(join(s.config.agentdStateDir, 'events-runtime.json'), 'previous run');
      const agentd: AgentdSupervisor = new AgentdSupervisor({ config: { ...s.config, agentdPort: port, python }, serverScript: join(s.dir, 'missing.cjs'),
        character: '', onStatus: () => { if (!agentd.coming) r.startIfStopped(); } });
      try {
        if (first === 'renderer') r.start(agentd.coming);
        assert.equal(r.pid, undefined);
        agentd.start();
        assert.ok(await until(10, () => agentd.state.kind === failure), `${failure}: ${agentd.state.kind}`);
        if (first === 'agentd') r.start(agentd.coming);
        assert.ok(await until(5, () => s.count() === 1), `${failure}, ${first} first: she never starts`);
      } finally {
        await agentd.stop();
        await r.stop();
        await s.done();
      }
    }
  }
});

test('starting again or selecting the first import before its hello keeps the original renderer', async () => {
  const s = setup(STAY), r = s.supervisor(1);
  try {
    r.start(true);  // No previous run: her first frame need not wait for the service.
    assert.ok(await until(5, () => s.count() === 1));
    const { pid } = r;
    r.start();
    r.restartAs('aster');
    await sleep(500);
    assert.equal(r.pid, pid);
    assert.equal(s.count(), 1);
  } finally {
    await r.stop();
    await s.done();
  }
});

test('a renderer that says no hello within the startup deadline is killed, shown failed, and restarted as after a crash', async () => {
  const s = setup(STAY), r = s.supervisor(0.01, 0.01);
  try {
    r.start();
    // The backoff's 10 ms moves on at once: the states seen, not the current one.
    assert.ok(await until(10, () => s.states.includes('failed(角色画面没有在限定时间内完成启动)')), `${s.states}`);
    assert.ok(await until(10, () => s.count() >= 2), `count=${s.count()} ${s.states}`);
  } finally {
    await r.stop();
    await s.done();
  }
});

test('a renderer that said its own hello outlives the startup deadline, and an error after it is no failed start', async () => {
  const s = setup(`import { existsSync } from 'node:fs';
setInterval(() => { if (existsSync(new URL('fail', import.meta.url))) process.stderr.write('error: load_failed: late\\n', () => process.exit(1)); }, 20);`);
  const { link, failures, hello } = fakeLink(s.dir), told: unknown[] = [];
  const launch = (startupTimeScale: number) => new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster', link,
    captureDir: s.dir, prefix: s.prefix, startupTimeScale, onFailed: (why) => told.push(why) });
  const r = launch(0.005), other = launch(0.005);
  try {
    r.start();
    hello(r.pid!);
    assert.ok(await until(5, () => s.count() === 1));
    await sleep(1200);
    assert.deepEqual([r.state.kind, failures, told], ['running', [], []]);
    writeFileSync(join(s.dir, 'fail'), '');
    assert.ok(await until(5, () => failures.length === 1));
    assert.deepEqual([failures, told], [[['aster', { code: 'load_failed', detail: 'late' }]], []]);
    await r.stop();
    rmSync(join(s.dir, 'fail'));
    other.start();
    hello(other.pid! + 1);
    assert.ok(await until(5, () => failures.length === 2), 'the hello of the renderer before it');
    assert.equal(failures[1]![1].code, 'startup_timeout');
  } finally {
    await r.stop();
    await other.stop();
    await s.done();
  }
});

test('any renderer or agentd exit nobody asked for waits to restart or fails naming why, and a start that cannot run says why at once', async () => {
  /** The state after an exit: a backoff that restarts, or a failure with its reason and code that restarts unless a restart
   *  cannot help; after a start (`restarts` absent), a failure with its reason. */
  const holds = (next: ChildState, at: string, restarts?: boolean) => {
    const wait = restartDelay(next), exit = restarts !== undefined;
    if (next.kind === 'backoff' && exit) {
      assert.ok(next.seconds > 0 && wait === next.seconds && (next.code ?? '') !== '', `${at}: ${JSON.stringify(next)}`);
    } else if (next.kind === 'failed') {
      assert.ok(next.reason.trim() !== '' && (!exit || (next.code ?? '') !== ''), `${at}: ${JSON.stringify(next)}`);
      if (restarts === true) assert.ok(wait !== null && wait > 0 && next.retryAt !== undefined && next.retryAt > Date.now(), `${at} never restarts: ${JSON.stringify(next)}`);
    } else assert.fail(`${at} is silent: ${JSON.stringify(next)}`);
  };
  /** A backoff after `priors` crashes, each `run` s after its start and started again `idle` s later, then a start `run` s ago. */
  const history = (priors: number, run: number, idle: number) => {
    let now = 1000;
    const backoff = new Backoff(() => now);
    for (let i = 0; i < priors; i++) {
      backoff.recordStart();
      now += run;
      backoff.recordCrash();
      now += idle;
    }
    backoff.recordStart();
    now += run;
    return backoff;
  };
  const exits: [number | null, string | null][] = [[0, null], [1, null], [2, null], [69, null], [71, null], [78, null], [null, 'SIGKILL'], [null, 'SIGSEGV']];
  // What the exit handler passes: the run's own error line, the deadline's startup_timeout, a bare line, none.
  const causes: Partial<Failure>[] = [{}, { code: 'pack_rejected', detail: 'bad keys' }, { code: 'new_code' }, { detail: 'Invalid(reason: "x")' },
    { code: 'startup_timeout', detail: 'no hello within 180 s' }];
  const agentdCauses: Failure[] = [{ code: 'agentd_exit' }, { code: 'agentd_exit', detail: 'Traceback (most recent call last)' }];
  for (let priors = 0; priors < 8; priors++) {
    for (const run of [1, 59, 61]) {
      for (const idle of [0, 20, 240]) {
        for (const [status, signal] of exits) {
          for (const cause of causes) {
            const gives = signal === null && (status === 69 || status === 71 || status === 78);
            holds(rendererExit(status, signal, history(priors, run, idle), cause),
              `renderer status=${status} signal=${signal} cause=${JSON.stringify(cause)} after ${priors} crashes run=${run} idle=${idle}`, !gives);
          }
        }
        for (const cause of agentdCauses) {
          holds(crashState(history(priors, run, idle).recordCrash(), cause), `agentd cause=${JSON.stringify(cause)} after ${priors} crashes run=${run} idle=${idle}`, true);
        }
      }
    }
  }
  const s = setup('process.exit(0);');
  try {
    const starts: [string, Partial<Config>, RendererLink][] = [
      ['link held by another', {}, fakeLink(s.dir, { listening: false, startFailure: { code: 'pipe_in_use', detail: 'EADDRINUSE' } }).link],
      ['link not listening', {}, fakeLink(s.dir, { listening: false }).link],
      ['no executable', { avatarExecutable: null }, fakeLink(s.dir).link],
    ];
    for (const [at, over, link] of starts) {
      const told: unknown[] = [], seen: ChildState[] = [];
      const r = new RendererSupervisor({ config: { ...s.config, ...over }, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster',
        link, captureDir: s.dir, prefix: s.prefix, onFailed: (why) => told.push(why), onStatus: (x) => seen.push(x) });
      r.start();
      holds(r.state, `renderer start, ${at}`);
      const failed = r.state as Extract<ChildState, { kind: 'failed' }>;
      assert.deepEqual([seen, told], [[failed], [failed.reason]], `renderer start, ${at}`);
    }
    assert.equal(s.count(), 0);
  } finally {
    await s.done();
  }
});

test('the page plays and stops an action, stops her speech and hides her over the link; a line too long closes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'l-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  await link.start();
  link.rendererStarted();
  const avatar = new FakeAvatar(link, { replies: true });
  const ctx = opsContext(dir, { avatar: link, setAvatarHidden: (hidden) => { link.setVisible(!hidden); } });
  const ops = new Map(Object.entries(avatarOps(ctx)));
  const stats: ({ fps: number; target_fps: number; render_scale: number } | null)[] = [];
  const page = new PageSession((_, stream, __, payload) => {
    if (stream === 'avatar.onStats' && payload) stats.push(JSON.parse(payload.data));
  });
  const call = async (op: string, ...args: unknown[]) => {
    const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    return reply.ok ? reply.value : reply.error.code;
  };
  const sent = async (type: string) => {
    assert.ok(await until(1, () => avatar.last(type) !== undefined), type);
    return avatar.last(type)!;
  };
  try {
    avatar.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions'] });
    assert.ok(await until(2, () => link.connected));
    // A poll can lose the earlier sample or charge it to the next frame budget.
    const pipeline = JSON.parse(readFileSync(join(import.meta.dirname, '../../../protocol/C3-host-ipc/examples/avatar-to-companion-pipeline.ndjson'), 'utf8').split('\n')[1]!);
    assert.equal(await call('avatar.onStats', 1), null);
    for (const target of [30, 60]) {
      avatar.send({ ...pipeline, character: 'aster', render: { ...pipeline.render, scale: target === 30 ? 100 : 70 }, fps: { requested: 60, target } });
      avatar.send({ type: 'stats', fps: target - 1, frame_ms_p95: 25, gpu_ms: 3, gpu_load: null });
    }
    assert.ok(await until(2, () => link.lastStats?.fps === 59));
    assert.deepEqual(stats.map((s) => s && [s.fps, s.target_fps, s.render_scale]), [null, [29, 30, 100], [59, 60, 70]]);
    assert.equal(await call('avatar.playAction', 'wave', 1, { loop: true }), null);
    const { play_id } = await sent('play_action');
    assert.equal(await call('avatar.stopAction'), null);
    assert.equal((await sent('stop_action')).play_id, play_id);
    assert.equal(await call('avatar.playAction', 'walk', 2), 'not_playable');
    assert.equal(await call('avatar.stopSpeech'), null);
    await sent('stop_speech');
    assert.equal(await call('avatar.setVisible', false), null);
    assert.equal((await sent('set_visible')).visible, false);
    assert.ok(await until(1, () => avatar.last('fps_tier')?.tier === 'paused'));
    avatar.socket.write(`${'x'.repeat(70000)}\n`);
    assert.ok(await until(2, () => !link.connected));
    assert.equal(stats.at(-1), null);
  } finally {
    page.end();
    avatar.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a main-loop stall or a system sleep, a gap between two ticks, never makes the watchdog kill a live renderer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'l-'));
  const lines: string[] = [], events: LinkEvent[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => lines.push(l), doing: () => 'avatar.preview.load 5 ms before' });
  link.on((e) => events.push(e));
  await link.start();
  link.rendererStarted();
  const clock = performance.now.bind(performance);
  let skew = (WATCHDOG.startupGrace + 1) * 1000;
  const later = mock.method(performance, 'now', () => clock() + skew);
  let avatar: FakeAvatar | undefined;
  const beat = () => avatar!.send({ type: 'heartbeat', frames: 0, render: 'idle' });
  let heartbeats: ReturnType<typeof setInterval> | undefined;
  try {
    avatar = new FakeAvatar(link, { replies: true });
    avatar.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: [] });
    assert.ok(await until(2, () => link.connected), lines.join('\n'));
    heartbeats = setInterval(beat, 100);
    assert.ok(!(await until(0.5, () => events.some((e) => e.kind === 'watchdog'))), lines.join('\n'));
    // No tick and no heartbeat read for 17 s; the first tick after it runs before the backed-up heartbeats are read.
    clearInterval(heartbeats);
    await sleep(50);
    skew += 17_000;
    assert.ok(await until(2, () => lines.some((l) => l.includes('main-loop stall'))), lines.join('\n'));
    assert.ok(lines.some((l) => /^main loop held 1[67]\d{3} ms, CPU \d+ ms, last call avatar\.preview\.load 5 ms before$/.test(l)), lines.join('\n'));
    assert.ok(!events.some((e) => e.kind === 'watchdog'), lines.join('\n'));
    heartbeats = setInterval(beat, 100);
    assert.ok(!(await until(1, () => events.some((e) => e.kind === 'watchdog'))), lines.join('\n'));
  } finally {
    clearInterval(heartbeats);
    later.mock.restore();
    avatar?.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('on Windows the link dials the renderer\'s pipe until it is there and after a drop, stays while she beats and reports her once she goes silent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p-'));
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\e6b-test-${process.pid}-${Date.now()}` : join(dir, 'avatar.pipe');
  const kills: LinkEvent[] = [];
  const link = new HostLink({ path, transport: 'pipe', pid: 4242, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  link.on((e) => { if (e.kind === 'watchdog') kills.push(e); });
  // The renderer owns the pipe: its hello as soon as the link connects, then a heartbeat every 100 ms.
  let pid = 700, socket: Socket | null = null;
  const send = (m: Record<string, unknown>) => socket?.write(`${JSON.stringify({ v: 1, ...m })}\n`);
  const server = createServer((s) => {
    socket = s;
    s.on('error', () => {}).resume();
    send({ type: 'hello', role: 'avatar', pid, protocol: 3, character: 'aster', capabilities: [] });
  });
  const beat = setInterval(() => send({ type: 'heartbeat', render: 'active', frames: 1 }), 100);
  const limits = WATCHDOG as { -readonly [K in keyof typeof WATCHDOG]: number }, saved = { ...WATCHDOG };
  Object.assign(limits, { silence: .6, startupGrace: 0 });
  try {
    await link.start();
    link.rendererStarted();
    await sleep(100);
    server.listen(path);
    assert.ok(await until(3, () => link.hello?.pid === 700));
    await sleep(800);
    assert.deepEqual(kills, []);
    pid = 701;
    socket!.destroy();
    assert.ok(await until(3, () => link.hello?.pid === 701));
    clearInterval(beat);
    send({ type: 'heartbeat', render: 'idle', frames: 0 });
    assert.ok(await until(10, () => kills.length > 0));
    assert.deepEqual(kills, [{ kind: 'watchdog', pid: 701, reason: 'heartbeat_timeout' }]);
  } finally {
    clearInterval(beat);
    Object.assign(limits, saved);
    link.stop();
    socket!.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hiding reaps the renderer and screens out restarts until shown', async () => {
  const s = setup(STAY);
  const renderer = s.supervisor(1);
  try {
    renderer.start();
    assert.ok(await until(3, () => s.count() === 1));
    const pid = renderer.pid!;
    renderer.setEnabled(false);
    await renderer.restart({ ...s.config, characters: [] });
    assert.equal(renderer.state.kind, 'stopped');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    renderer.startIfStopped();
    assert.equal(s.count(), 1);
    // A package was installed after the restart. A show needs its current launch arguments.
    s.config.characters = [{ ...s.config.characters[0]!, avatarArgs: ['--character-catalog', 'new-library/current.json'] }];
    renderer.setEnabled(true);
    assert.ok(await until(3, () => s.count() === 2));
    assert.notEqual(renderer.pid, pid);
    assert.match(readFileSync(join(s.dir, 'launches'), 'utf8').trim().split('\n').at(-1)!, /--character-catalog new-library\/current\.json/);
  } finally {
    await renderer.stop();
    await s.done();
  }
});
