// The renderer's supervision (src/main/renderer/supervisor.ts) over small Node scripts, and the host link
// (src/main/renderer/link.ts) and avatar ops against an in-test avatar on a temp socket or named pipe.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net, { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { Backoff, type ChildState, crashState, restartDelay, stateText } from '../src/common/agentd.ts';
import { handle } from '../src/common/bridge.ts';
import { decodeLine, type C3Message, type Failure, WATCHDOG } from '../src/common/c3.ts';
import { rendererExit } from '../src/common/components.ts';
import type { Config } from '../src/common/config.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdSupervisor } from '../src/main/agentd/supervisor.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs, logPath } from '../src/main/log.ts';
import { avatarOps } from '../src/main/ops/avatar.ts';
import type { OpsContext } from '../src/main/ops/index.ts';
import { HostLink, hostPipePath, hostSocketPath, type LinkEvent } from '../src/main/renderer/link.ts';
import { type Loading, rendererArguments, type RendererLink, RendererSupervisor } from '../src/main/renderer/supervisor.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { sleep, until } from './wait.ts';

/** The link listens on a Unix socket here, the macOS transport; on Windows it connects to the renderer's named pipe. */
const LISTENING_LINK = process.platform === 'win32' ? "only macOS's link listens on a socket; on Windows it dials the renderer's pipe" : false;

/** A fake renderer: a Node script that appends its pid and arguments to `launches`, then runs `body` (JavaScript). */
const fakeRenderer = (launches: string, body: string) =>
  `import { appendFileSync, renameSync, writeFileSync } from 'node:fs';\n`
  + `appendFileSync(${JSON.stringify(launches)}, \`\${process.pid} \${process.argv.slice(2).join(' ')}\\n\`);\n${body}\n`;
/** Keeps a fake renderer running until it is killed. */
const STAY = 'setInterval(() => {}, 1000);';

/** A temp support dir and config.json whose avatar_executable is this Node, which the supervisor gives `prefix` (the fake renderer). */
function setup(body: string, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'r-')), support = join(dir, 's');
  mkdirSync(support);
  const script = join(dir, 'avatar.mjs'), launches = join(dir, 'launches');
  writeFileSync(script, fakeRenderer(launches, body));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], avatar_executable: process.execPath, agentd_dir: dir,
    python: '/usr/bin/false', agentd_port: 1, support_dir: support, agentd_state_dir: join(dir, 'state'), ...extra }));
  const config = loadConfig(configPath);
  const states: string[] = [];
  const count = () => (existsSync(launches) ? readFileSync(launches, 'utf8').split('\n').filter(Boolean).length : 0);
  const prefix = [script];
  const supervisor = (timeScale = 0.01, startupTimeScale = 1) => new RendererSupervisor({ config, settings: () => ({}), state: () => ({}), platform: 'mac',
    character: () => 'aster', link: null, captureDir: join(dir, 'captures'), timeScale, startupTimeScale, prefix,
    onStatus: (s: ChildState) => states.push(stateText(s)) });
  const rewrite = (next: string) => writeFileSync(script, fakeRenderer(launches, next));
  return { dir, config, states, count, supervisor, prefix, rewrite, done: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

test('the socket path falls back to a per-user /tmp directory past 103 bytes; the pipe path is per support dir', () => {
  assert.equal(hostSocketPath('/Users/a/s', 501), '/Users/a/s/run/avatar.sock');
  const long = `/Users/a/${'x'.repeat(100)}`;
  assert.match(hostSocketPath(long, 501), /^\/tmp\/agentic-complex-501-[0-9a-f]{16}\/avatar\.sock$/);
  assert.equal(hostSocketPath(long, 501), hostSocketPath(`${long}/`, 501));
  assert.match(hostPipePath('C:\\Users\\a\\s'), /^\\\\\.\\pipe\\agentic-complex-[0-9a-f]{16}-avatar$/);
});

test('on Windows the renderer always gets --agentic-complex-hide-on-screen-capture, on unless the setting is off; macOS never', () => {
  const s = setup('', { characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app', avatar_args: ['--package', 'C:\\p'] }] });
  try {
    const args = (platform: 'mac' | 'windows', settings: Record<string, unknown>) => rendererArguments({ config: s.config, character: 'aster',
      parentPid: 42, startupPath: '/x', socketPath: '\\\\.\\pipe\\p', captureDir: '/p', settings, state: {}, platform });
    const flag = '--agentic-complex-hide-on-screen-capture';
    const value = (a: string[]) => (a.includes(flag) ? a[a.indexOf(flag) + 1] : null);
    // Unsaved, the setting is on, as the settings page shows it.
    assert.equal(value(args('windows', {})), '1');
    assert.equal(value(args('windows', { hide_on_screen_capture: false })), '0');
    assert.equal(value(args('windows', { hide_on_screen_capture: true })), '1');
    assert.equal(value(args('mac', { hide_on_screen_capture: true })), null);
    assert.deepEqual(args('mac', {}), rendererArguments({ config: s.config, character: 'aster', parentPid: 42, startupPath: '/x',
      socketPath: '\\\\.\\pipe\\p', captureDir: '/p', settings: {}, state: {}, platform: 'mac' }));
    // The frame package comes through avatar_args; the pipe stays last.
    assert.deepEqual(args('windows', {}).slice(-4), ['--package', 'C:\\p', '--agentic-complex-host-socket', '\\\\.\\pipe\\p']);
  } finally {
    s.done();
  }
});

for (const [status, code, reason] of [[78, 'load_failed', '角色渲染程序没能载入这个角色'], [69, 'gpu_unavailable', '这台电脑的显卡现在无法运行角色渲染']] as const) {
  test(`exit ${status} without an error line fails as ${code} and is not restarted`, async () => {
    const s = setup(`process.exit(${status});`);
    try {
      const r = s.supervisor();
      r.start();
      assert.ok(await until(5, () => r.state.kind === 'failed'), `${s.states}`);
      assert.deepEqual(r.state, { kind: 'failed', reason, code });
      assert.deepEqual(r.loading, { kind: 'failed', message: reason, code });
      await sleep(500);
      assert.equal(s.count(), 1);
    } finally {
      s.done();
    }
  });
}

/** A RendererLink that is listening and never connects; `failures` gets each rendererFailed. */
function fakeLink(dir: string, over: Partial<RendererLink> = {}) {
  const failures: [string, Failure][] = [];
  const link: RendererLink = { listening: true, startFailure: null, path: join(dir, 'avatar.sock'), connected: false, currentCharacter: null,
    sendQuit: () => false, rendererFailed: (character, failure) => { failures.push([character, failure]); }, rendererStarted: () => {},
    rendererStopped: () => {}, ...over };
  return { link, failures };
}

test('a failed startup status shows its code at once, tells the link, and is the exit\'s cause without an error line', async () => {
  const s = setup(`const path = process.argv[process.argv.indexOf('--agentic-complex-startup-status') + 1];
writeFileSync(path + '.t', JSON.stringify({ character: 'aster', code: 'expression_mapping_unadaptable', detail: 'player core: Unadaptable original expression mapping', pid: process.pid, schema: 'endfield-startup/v1', stage: 'failed' }));
renameSync(path + '.t', path);
setTimeout(() => process.exit(78), 1500);`);
  try {
    const { link, failures } = fakeLink(s.dir);
    const loading: unknown[] = [];
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster', link,
      captureDir: s.dir, prefix: s.prefix, onLoading: (l) => loading.push(l) });
    r.start();
    const failure = { code: 'expression_mapping_unadaptable', detail: 'player core: Unadaptable original expression mapping' };
    const reason = '角色包的表情映射与当前 app 的表情驱动不匹配';
    assert.ok(await until(5, () => failures.length === 1), JSON.stringify(loading));
    assert.equal(r.state.kind, 'running', 'before it exits');
    assert.deepEqual(loading.at(-1), { kind: 'failed', message: reason, ...failure });
    assert.deepEqual(failures, [['aster', failure]]);
    assert.ok(await until(5, () => r.state.kind === 'failed'));
    assert.deepEqual(r.state, { kind: 'failed', reason, ...failure });
  } finally {
    s.done();
  }
});

test('a crash carries its code into the backoff state, host_exit without one; the fifth is crash_loop', async () => {
  const s = setup(`console.error('error: pack_rejected: bad keys');
process.exit(1);`);
  try {
    const states: ChildState[] = [];
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster', link: null,
      captureDir: s.dir, prefix: s.prefix, timeScale: 0.01, onStatus: (x) => states.push(x) });
    r.start();
    assert.ok(await until(10, () => r.state.kind === 'failed'));
    assert.deepEqual(states.find((x) => x.kind === 'backoff'), { kind: 'backoff', seconds: 1, code: 'pack_rejected', detail: 'bad keys' });
    const { retryAt: _next, ...failed } = r.state as Extract<ChildState, { kind: 'failed' }>;
    assert.deepEqual(failed, { kind: 'failed', reason: '300 秒内崩溃 5 次', code: 'crash_loop', detail: 'pack_rejected: bad keys' });
    await r.stop();
  } finally {
    s.done();
  }
});

test('two restarts at once start one renderer; stop() leaves none running', async () => {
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
    assert.equal(s.count(), 2);
  } finally {
    for (const pid of pids().filter(alive)) process.kill(pid, 'SIGKILL');
    s.done();
  }
});

test('a renderer that writes no ready status within the startup deadline is killed, shown failed, and restarted as after a crash', async () => {
  const s = setup(STAY);
  const r = s.supervisor(0.01, 0.01);
  try {
    r.start();
    // The backoff's 10 ms moves on at once: the states seen, not the current one.
    assert.ok(await until(10, () => s.states.includes('failed(角色渲染程序没有在限定时间内完成启动)')), `${s.states}`);
    // The backoff's 1 s (10 ms here), then a new launch.
    assert.ok(await until(10, () => s.count() >= 2), `count=${s.count()} ${s.states}`);
    assert.ok(s.states.includes('backoff(1)'), `${s.states}`);
    // Its own SIGKILL is the quit of startup_timeout, not a host_exit.
    await flushLogs();
    const errors = join(s.config.supportDir, 'logs/error.jsonl');
    const records = (existsSync(errors) ? readFileSync(errors, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(records.map((x) => [x.component, x.code]), []);
    const exits = readFileSync(logPath(s.config.supportDir, 'companion'), 'utf8').split('\n').filter((l) => / child=avatar /.test(l));
    assert.match(exits[0]!, /supervisor: closed\(quit\) child=avatar reason=startup_timeout runtime=/);
  } finally {
    await r.stop();
    s.done();
  }
});

test('any renderer or agentd exit nobody asked for waits to restart or fails naming why, and a start that cannot run says why at once (3032 states)', () => {
  let states = 0;
  /** The state after an exit: a backoff that restarts, or a failure with its reason and code that restarts unless a restart
   *  cannot help; after a start (`restarts` absent), a failure with its reason. */
  const holds = (next: ChildState, at: string, restarts?: boolean) => {
    states += 1;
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
  // What the exit handler passes: the run's own error line, its startup status's failure (startup_timeout the deadline's), a bare line, none.
  const causes: Partial<Failure>[] = [{}, { code: 'pack_rejected', detail: 'bad keys' }, { code: 'new_code' }, { detail: 'Invalid(reason: "x")' },
    { code: 'startup_timeout', detail: 'no ready startup status within 180 s' }];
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
    const starts: [string, Partial<Config>, RendererLink | null][] = [
      ['no renderer component', { missingComponents: { renderer: 'componentMissing' } }, null],
      ['no character library', { characterLibraryMissing: ['agentd', 'characters.aster'] }, null],
      ['link held by another', {}, fakeLink(s.dir, { listening: false, startFailure: { code: 'pipe_in_use', detail: 'EADDRINUSE' } }).link],
      ['link not listening', {}, fakeLink(s.dir, { listening: false }).link],
      ['no executable', { avatarExecutable: null }, null],
    ];
    for (const [at, over, link] of starts) {
      const loading: Loading[] = [], seen: ChildState[] = [];
      const r = new RendererSupervisor({ config: { ...s.config, ...over }, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster',
        link, captureDir: s.dir, prefix: s.prefix, onLoading: (l) => loading.push(l), onStatus: (x) => seen.push(x) });
      r.start();
      holds(r.state, `renderer start, ${at}`);
      const failed = r.state as Extract<ChildState, { kind: 'failed' }>;
      assert.deepEqual([seen, loading], [[failed], [{ kind: 'failed', message: failed.reason, ...(failed.code !== undefined && { code: failed.code }),
        ...(failed.detail !== undefined && { detail: failed.detail }) }]], `renderer start, ${at}`);
    }
    for (const [at, over] of [['no agentd component', { missingComponents: { agentd: 'requirementUnmet' } }],
      ['no runtime.python', { missingComponents: { 'runtime.python': 'componentMissing' } }],
      ['no character library', { characterLibraryMissing: ['characters.aster'] }]] as [string, Partial<Config>][]) {
      const seen: ChildState[] = [];
      const agentd = new AgentdSupervisor({ config: { ...s.config, ...over }, launcherScript: s.prefix[0]!, character: '', onStatus: (x) => seen.push(x) });
      agentd.start();
      holds(agentd.state, `agentd start, ${at}`);
      assert.deepEqual(seen, [agentd.state], `agentd start, ${at}`);
    }
    assert.equal(s.count(), 0);
  } finally {
    s.done();
  }
  assert.equal(states, 3032);
});

test('a text-only character or none leaves the renderer stopped', async () => {
  const s = setup('process.exit(0);');
  try {
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => '', link: null, captureDir: s.dir });
    r.start();
    await sleep(200);
    assert.equal(r.state.kind, 'stopped');
    assert.equal(s.count(), 0);
  } finally {
    s.done();
  }
});

test('host link: hello handshake, fps_tier, avatar ops over C3, watchdog timeout, the next connection and a too-long line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'l-'));
  const lines: string[] = [], events: LinkEvent[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => lines.push(l) });
  link.on((e) => events.push(e));
  await link.start();
  link.rendererStarted();
  // The link's clock past the watchdog's startup grace.
  const clock = performance.now.bind(performance);
  const later = mock.method(performance, 'now', () => clock() + (WATCHDOG.startupGrace + 1) * 1000);
  let avatar: FakeAvatar | undefined, second: FakeAvatar | undefined;
  try {
    assert.ok(link.listening, JSON.stringify(link.startFailure));
    avatar = new FakeAvatar(link, { replies: true });
    avatar.send({ type: 'heartbeat', seq: 0, click_through: true });
    avatar.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', appearance: 'default', appearances: [{ id: 'default', name: '默认' }],
      capabilities: ['heartbeat', 'ack', 'actions', 'action_loop'], build: { git: 'abc', renderer: 'metal' } });
    assert.ok(await until(2, () => avatar!.got.length >= 2), `${avatar.types()}`);
    assert.deepEqual(avatar.got[0], { v: 1, type: 'hello', role: 'companion', pid: 4242, protocol: 1,
      capabilities: ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings'], build: { git: 't', version: 't' } });
    assert.deepEqual({ ...avatar.got[1], req: 0 }, { v: 1, type: 'fps_tier', tier: 'interactive', fps: 60, user_fps: 60, battery_low: true, req: 0 });
    assert.ok(link.connected);
    assert.ok(!events.some((e) => e.kind === 'message' && e.message.type === 'heartbeat'), 'the heartbeat before hello is dropped');
    avatar.send({ type: 'stats', fps: 60, frame_ms_p95: 17.5, gpu_ms: 3, gpu_load: null });
    avatar.send({ type: 'placement', x: 10, y: 20, scale: 1.5, display_id: 1, reason: 'start' });

    const ctx = { surface: 'main', routes, config: { path: '', supportDir: null, devResources: null }, supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {},
      avatar: () => ({ kind: 'running' }) }, avatar: link, library: { launched: 'aster' } } as unknown as OpsContext;
    const ops = new Map(Object.entries(avatarOps(ctx))), page = new PageSession(() => {});
    const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
    const heartbeats = setInterval(() => avatar!.send({ type: 'heartbeat', seq: 1, click_through: false }), 100);
    try {
      assert.ok(await until(2, () => link.lastPlacement !== null));
      assert.deepEqual(await call('avatar.state'), { ok: true, value: { running: true, visible: true, scale: 1.5, clickThroughAll: false,
        speaking: false, characterId: 'aster', appearanceId: 'default' } });
      assert.deepEqual(await call('avatar.details'), { ok: true, value: { renderer: 'metal', build: 'abc', pipeline: null,
        placement: { x: 10, y: 20, scale: 1.5 }, livePose: false } });
      const actions = await call('avatar.actions') as { ok: true; value: Record<string, unknown>[] };
      assert.deepEqual(actions.value.map((a) => [a.id, a.enabled, a.playable, a.defaultEnabled, a.requiredReason ?? null]),
        [['wave', true, true, true, null], ['walk', true, false, false, '移动']]);
      assert.deepEqual(actions.value[1]!.media, { bgm: false, face: true, camera: false });
      assert.deepEqual(await call('avatar.playAction', 'wave', 1, { loop: true }), { ok: true, value: null });
      const play = avatar.got.find((m) => m.type === 'play_action')!;
      assert.deepEqual({ ...play, play_id: '' }, { v: 1, type: 'play_action', play_id: '', character: 'aster', id: 'wave', speed: 1, loop: true });
      assert.deepEqual(await call('avatar.stopAction'), { ok: true, value: null });
      assert.ok(await until(1, () => avatar!.types().includes('stop_action')));
      assert.deepEqual(avatar.got.find((m) => m.type === 'stop_action'), { v: 1, type: 'stop_action', play_id: play.play_id });
      assert.deepEqual(await call('avatar.playAction', 'walk', 2), { ok: false, error: { code: 'not_playable', detail: '该动作不支持单独播放' } });
      assert.deepEqual(await call('avatar.playAction', 'wave', 3), { ok: false, error: { code: 'invalid_args',
        detail: 'action id, speed 0.5, 1 or 2, and {loop?}' } });
      assert.deepEqual(await call('avatar.setVisible', false), { ok: true, value: null });
      assert.ok(await until(1, () => avatar!.got.some((m) => m.type === 'fps_tier' && m.tier === 'paused')));
      assert.equal(avatar.got.find((m) => m.type === 'set_visible')?.visible, false);
      assert.equal(((await call('avatar.state')) as { value: { visible: boolean } }).value.visible, false);
      assert.deepEqual(await call('avatar.stopSpeech'), { ok: true, value: null });
      assert.ok(await until(1, () => avatar!.types().includes('stop_speech')));
      assert.deepEqual(avatar.got.find((m) => m.type === 'stop_speech'), { v: 1, type: 'stop_speech', reason: 'barge_in' });
      assert.ok(link.sendQuit('restart'));
      assert.ok(await until(1, () => avatar!.types().includes('quit')));
      assert.deepEqual(avatar.got.at(-1), { v: 1, type: 'quit', reason: 'restart' });
      await call('avatar.setVisible', true);
    } finally {
      clearInterval(heartbeats);
    }
    // Clicked through now, then hidden: shown again, the last heartbeat takes the mouse, so 8.0 s of silence kills.
    avatar.send({ type: 'heartbeat', seq: 2, click_through: false });
    assert.ok(await until(10, () => events.some((e) => e.kind === 'watchdog')), lines.join('\n'));
    assert.deepEqual(events.find((e) => e.kind === 'watchdog'), { kind: 'watchdog', pid: 99, reason: 'heartbeat_timeout' });

    // The killed renderer's connection closes before the restarted one says hello.
    avatar.close();
    assert.ok(await until(2, () => events.some((e) => e.kind === 'lost')), lines.join('\n'));
    second = new FakeAvatar(link, { replies: true });
    second.send({ type: 'hello', role: 'avatar', pid: 100, protocol: 1, character: 'cedar', capabilities: [] });
    assert.ok(await until(2, () => link.hello?.pid === 100), lines.join('\n'));
    assert.equal(link.currentCharacter, 'cedar');
    assert.deepEqual(await call2(link, 'avatar.actions'), { ok: false, error: { code: 'not_implemented', detail: '当前版本角色不支持动作设置' } });
    second.socket.write(`${'x'.repeat(70000)}\n`);
    assert.ok(await until(2, () => !link.connected), lines.join('\n'));
    assert.ok(lines.some((l) => l.includes('行超过 65536 字节')), lines.join('\n'));
  } finally {
    later.mock.restore();
    avatar?.close();
    second?.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host link: a main-loop stall that delays the watchdog tick resets its clocks instead of killing a live renderer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'l-'));
  const lines: string[] = [], events: LinkEvent[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => lines.push(l) });
  link.on((e) => events.push(e));
  await link.start();
  link.rendererStarted();
  const clock = performance.now.bind(performance);
  let skew = (WATCHDOG.startupGrace + 1) * 1000;
  const later = mock.method(performance, 'now', () => clock() + skew);
  let avatar: FakeAvatar | undefined;
  const beat = () => avatar!.send({ type: 'heartbeat', seq: 1, click_through: false });
  let heartbeats: ReturnType<typeof setInterval> | undefined;
  try {
    avatar = new FakeAvatar(link, { replies: true });
    avatar.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['heartbeat'] });
    assert.ok(await until(2, () => link.connected), lines.join('\n'));
    heartbeats = setInterval(beat, 100);
    assert.ok(!(await until(0.5, () => events.some((e) => e.kind === 'watchdog'))), lines.join('\n'));
    // No tick and no heartbeat read for 17 s; the first tick after it runs before the backed-up heartbeats are read.
    clearInterval(heartbeats);
    await sleep(50);
    skew += 17_000;
    assert.ok(await until(2, () => lines.some((l) => l.includes('main-loop stall'))), lines.join('\n'));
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

test("host link: a set_character the renderer does not answer within C3's 20 s is switch_timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'h-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, timeScale: WAIT_OUT_SCALE });
  await link.start();
  link.rendererStarted();
  const events: unknown[] = [];
  link.on((e) => { if (e.kind === 'character') events.push(e.event); });
  const avatar = new FakeAvatar(link, { waitsOut: 'set_character' });
  try {
    avatar.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: [] });
    assert.ok(await until(2, () => events.length === 1));
    link.sendSetCharacter('birch', null);
    assert.ok(await until(2, () => events.length === 2));
    assert.deepEqual(events[1], { kind: 'failed', id: 'birch', reason: 'switch_timeout' });
  } finally {
    avatar.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host link: a socket that cannot be listened on is pipe_in_use when another holds it, else link_start_failed, with the error as detail', { skip: LISTENING_LINK }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'h-'));
  const listen = mock.method(net.Server.prototype, 'listen', function (this: net.Server) {
    const e = Object.assign(new Error('listen EADDRINUSE: address already in use /x/avatar.sock'), { code: 'EADDRINUSE' });
    queueMicrotask(() => this.emit('error', e));
    return this;
  });
  try {
    const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 1, build: { git: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
    await link.start();
    assert.deepEqual(link.startFailure, { code: 'pipe_in_use', detail: 'listen EADDRINUSE: address already in use /x/avatar.sock' });
    listen.mock.restore();
    const long = new HostLink({ path: join(dir, 'x'.repeat(120)), transport: 'unix', pid: 1, build: { git: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
    await long.start();
    assert.equal(long.startFailure?.code, 'link_start_failed');
    assert.match(long.startFailure?.detail ?? '', /socket 路径超过 103 字节/);
  } finally {
    listen.mock.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The Windows renderer's end of C3: it owns the pipe (a Unix socket off Windows, which the link dials the same way). */
class PipeRenderer {
  readonly server: Server;
  readonly got: C3Message[][] = [];
  socket: Socket | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private frames = 0;
  readonly path: string;
  private readonly pid: () => number;
  constructor(path: string, pid: () => number) {
    this.path = path;
    this.pid = pid;
    this.server = createServer((socket) => {
      this.socket = socket;
      const got: C3Message[] = [];
      this.got.push(got);
      let buffer = '';
      socket.on('error', () => {});
      socket.on('data', (d) => {
        buffer += d.toString();
        for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
          const m = decodeLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          if (m) got.push(m);
        }
      });
      // efw's order: the hello as soon as the link connects, then a heartbeat every 100 ms.
      this.send({ type: 'hello', role: 'avatar', pid: this.pid(), protocol: 1, character: 'aster',
        capabilities: ['heartbeat', 'render_progress', 'ack', 'actions', 'action_loop', 'pipeline'], build: { git: 'unknown', renderer: 'd3d11' } });
      this.send({ type: 'pipeline', renderer: 'd3d11', character: 'aster', appearance: 'default', appearance_fallback: null,
        render: { ssaa: 1, shadow_resolution: 1024, outline: 'original', unsupported: [] }, fps: { requested: 60, target: 60 },
        suspended: null, gpu: { allocated_mb: 0 }, frames: { submitted: 1, completed: 1 }, clip: 'idle', error: null });
      this.heartbeats(true);
    });
  }
  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(this.path, resolve));
  }
  send(m: Record<string, unknown>): void {
    this.socket?.write(`${JSON.stringify({ v: 1, ...m })}\n`);
  }
  /** Heartbeats every 100 ms, clicked through as efw's always are; false stops them. */
  heartbeats(on: boolean, clickThrough = true): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = on ? setInterval(() => this.send({ type: 'heartbeat', seq: 1, click_through: clickThrough, render: 'active', frames: ++this.frames }), 100) : null;
  }
  close(): void {
    this.heartbeats(false);
    this.socket?.destroy();
    this.server.close();
  }
}

test('pipe link: dials until the renderer\'s pipe is there, handshakes, keeps the watchdog fed, and after a drop dials again for a new hello', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p-'));
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\e6b-test-${process.pid}-${Date.now()}` : join(dir, 'avatar.pipe');
  const lines: string[] = [], events: LinkEvent[] = [];
  const link = new HostLink({ path, transport: 'pipe', pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => lines.push(l) });
  link.on((e) => events.push(e));
  let pid = 700;
  const renderer = new PipeRenderer(path, () => pid);
  const clock = performance.now.bind(performance);
  let later: { mock: { restore(): void } } | undefined;
  try {
    await link.start();
    link.rendererStarted();
    // The link's clock past the watchdog's startup grace.
    later = mock.method(performance, 'now', () => clock() + (WATCHDOG.startupGrace + 1) * 1000);
    assert.ok(link.listening);
    // Nothing to dial yet: the link keeps trying every 0.5 s.
    await sleep(700);
    assert.ok(!link.connected);
    await renderer.listen();
    assert.ok(await until(2, () => link.connected), lines.join('\n'));
    assert.equal(link.hello?.pid, 700);
    assert.equal(link.lastPipeline?.renderer, 'd3d11');
    assert.ok(await until(1, () => (renderer.got[0]?.length ?? 0) >= 2));
    assert.deepEqual(renderer.got[0]![0], { v: 1, type: 'hello', role: 'companion', pid: 4242, protocol: 1,
      capabilities: ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings'], build: { git: 't', version: 't' } });
    assert.equal(renderer.got[0]![1]!.type, 'fps_tier');
    // Heartbeats keep the watchdog quiet.
    await sleep(1200);
    assert.ok(!events.some((e) => e.kind === 'watchdog'), lines.join('\n'));
    assert.ok(link.sendQuit('test'));
    assert.ok(await until(1, () => renderer.got[0]!.some((m) => m.type === 'quit')));

    // The renderer drops the connection and keeps the pipe; the link dials again and the next hello is a new handshake.
    pid = 701;
    renderer.socket!.destroy();
    assert.ok(await until(1, () => events.some((e) => e.kind === 'lost')), lines.join('\n'));
    assert.ok(await until(2, () => link.connected && link.hello?.pid === 701), lines.join('\n'));
    assert.equal(renderer.got.length, 2);
    assert.ok(await until(1, () => renderer.got[1]!.some((m) => m.type === 'hello')));

    // A renderer that takes the mouse and then goes silent is reported to the supervisor.
    renderer.heartbeats(false);
    renderer.send({ type: 'heartbeat', seq: 2, click_through: false, render: 'idle', frames: 0 });
    assert.ok(await until(10, () => events.some((e) => e.kind === 'watchdog')), lines.join('\n'));
    assert.deepEqual(events.find((e) => e.kind === 'watchdog'), { kind: 'watchdog', pid: 701, reason: 'heartbeat_timeout' });
  } finally {
    later?.mock.restore();
    link.stop();
    renderer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pipe link: dials only while the supervisor\'s renderer runs, not before it starts nor once it is hidden', async () => {
  const s = setup(STAY);
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\e6b-test-${process.pid}-${Date.now()}` : join(s.dir, 'avatar.pipe');
  let dials = 0;
  // Each connection is closed at once: the link dials again every LINK_TIMING.reconnect for as long as it dials.
  const pipe = createServer((socket) => { dials += 1; socket.destroy(); });
  await new Promise<void>((resolve) => pipe.listen(path, resolve));
  const link = new HostLink({ path, transport: 'pipe', pid: 4242, build: { git: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), platform: 'mac', character: () => 'aster', link,
    captureDir: s.dir, prefix: s.prefix });
  try {
    await link.start();
    await sleep(700);
    assert.equal(dials, 0, 'no renderer yet');
    r.start();
    assert.ok(await until(3, () => dials >= 2), `${dials} dials`);
    r.setEnabled(false);
    assert.ok(await until(5, () => r.state.kind === 'stopped'), stateText(r.state));
    await sleep(100);
    const hidden = dials;
    await sleep(1200);
    assert.equal(dials, hidden, 'hidden');
  } finally {
    await r.stop();
    link.stop();
    pipe.close();
    s.done();
  }
});

function call2(link: HostLink, op: string, ...args: unknown[]) {
  const ctx = { surface: 'main', routes, config: { path: '', supportDir: null, devResources: null }, supervisor: null, avatar: link, library: null } as unknown as OpsContext;
  return handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, new Map(Object.entries(avatarOps(ctx))), new PageSession(() => {}));
}

test('hiding reaps the renderer and screens out restarts until shown', async () => {
  const s = setup(STAY);
  const renderer = s.supervisor(1);
  try {
    renderer.start();
    assert.ok(await until(3, () => s.count() === 1));
    const pid = renderer.pid!;
    renderer.setEnabled(false);
    await renderer.restart();
    assert.equal(renderer.state.kind, 'stopped');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    renderer.startIfStopped();
    assert.equal(s.count(), 1);
    renderer.setEnabled(true);
    assert.ok(await until(3, () => s.count() === 2));
    assert.notEqual(renderer.pid, pid);
  } finally {
    await renderer.stop();
    s.done();
  }
});

test('HostLink.setSuspended pauses watchdog ticks during sleep and resets watchdog timestamps on wake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-suspend-'));
  const events: LinkEvent[] = [];
  const link = new HostLink({
    ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: false }),
    log: () => {},
  });
  link.on((e) => events.push(e));
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link, { replies: true });
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, capabilities: ['ack'] });
    assert.ok(await until(2, () => a.types().includes('fps_tier')));
    a.send({ type: 'heartbeat', seq: 1, click_through: false });
    await sleep(30);
    link.setSuspended(true);
    // Simulate a long system sleep by advancing performance.now() past WATCHDOG.receiving (8s).
    const baseNow = performance.now();
    const fakeNow = mock.method(performance, 'now', () => baseNow + (WATCHDOG.receiving + 60) * 1000);
    try {
      await sleep(150);
      assert.equal(events.some((e) => e.kind === 'watchdog'), false, 'no watchdog kill while suspended');
      link.setSuspended(false);
      await sleep(150);
      assert.equal(events.some((e) => e.kind === 'watchdog'), false, 'no immediate watchdog kill right after wake');
    } finally {
      fakeNow.mock.restore();
    }
  } finally {
    a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
