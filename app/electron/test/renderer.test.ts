// The renderer's supervision (src/main/renderer/supervisor.ts) over small Node scripts, and the host link
// (src/main/renderer/link.ts) and avatar ops against an in-test avatar on a temp socket or named pipe.
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net, { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { type ChildState, stateText } from '../src/common/agentd.ts';
import { handle } from '../src/common/bridge.ts';
import { decodeLine, type C3Message, type Failure, WATCHDOG } from '../src/common/c3.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { errorLineFailure } from '../src/main/child.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs, logPath } from '../src/main/log.ts';
import { avatarOps } from '../src/main/ops/avatar.ts';
import type { OpsContext } from '../src/main/ops/index.ts';
import { HostLink, hostPipePath, hostSocketPath, type LinkEvent } from '../src/main/renderer/link.ts';
import { readStartupStatus, rendererArguments, type RendererLink, RendererSupervisor } from '../src/main/renderer/supervisor.ts';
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
  const supervisor = (timeScale = 0.01, startupTimeScale = 1) => new RendererSupervisor({ config, settings: () => ({}), state: () => ({}),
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

test("the renderer's command line: fixed head, remembered state, render settings, avatar_args, socket last", () => {
  const s = setup('', { characters: [{ id: 'aster', name: '示例甲', avatar_app: '/A.app', avatar_args: ['--character-catalog', '/c.json'] }] });
  try {
    const args = rendererArguments({ config: s.config, character: 'aster', parentPid: 42, startupPath: '/r/startup-1.json',
      socketPath: '/r/avatar.sock', captureDir: '/p',
      settings: { viewport: 'window', battery_low_fps: false, bust_camera_yaw: 12.3, render_fps: '45', framing: 'bust' },
      state: { last_appearance: { aster: 'toppotential' }, hidden_layers: { aster: ['coat', 'hat'] }, window_scale: { aster: 1.25 } } });
    assert.deepEqual(args.slice(0, 10), ['--agentic-complex-window-level', 'status', '--agentic-complex-parent-pid', '42',
      '--agentic-complex-agentd', `${s.config.agentdStateDir}/events-runtime.json`, '--agentic-complex-character', 'aster',
      '--agentic-complex-startup-status', '/r/startup-1.json']);
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(value('--agentic-complex-appearance'), 'toppotential');
    assert.equal(value('--agentic-complex-hidden-layers'), 'coat,hat');
    assert.equal(value('--agentic-complex-viewport'), 'window');
    assert.equal(value('--agentic-complex-scale'), '1.250');
    assert.equal(value('--agentic-complex-battery-low-fps'), '0');
    assert.equal(value('--agentic-complex-camera-yaw'), '12.5');
    assert.equal(value('--agentic-complex-render-fps'), '45');
    assert.equal(value('--agentic-complex-camera-framing'), 'bust');
    assert.equal(value('--agentic-complex-camera-distance'), '1');
    assert.equal(value('--agentic-complex-camera-fov'), '35');
    assert.ok(!args.includes('--agentic-complex-camera-bust-cut') && !args.includes('--agentic-complex-camera-zoom'));
    assert.equal(value('--agentic-complex-capture-dir'), '/p');
    assert.deepEqual(args.slice(-4), ['--character-catalog', '/c.json', '--agentic-complex-host-socket', '/r/avatar.sock']);
    const plain = rendererArguments({ config: s.config, character: 'aster', parentPid: 42, startupPath: '/x', socketPath: null,
      captureDir: '/p', settings: {}, state: {} });
    assert.equal(plain[plain.indexOf('--agentic-complex-viewport') + 1], 'fullscreen');
    for (const flag of ['--agentic-complex-appearance', '--agentic-complex-scale', '--agentic-complex-battery-low-fps',
      '--agentic-complex-host-socket', '--agentic-complex-camera-framing']) assert.ok(!plain.includes(flag), flag);
  } finally {
    s.done();
  }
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
      socketPath: '\\\\.\\pipe\\p', captureDir: '/p', settings: {}, state: {} }));
    // The frame package comes through avatar_args; the pipe stays last.
    assert.deepEqual(args('windows', {}).slice(-4), ['--package', 'C:\\p', '--agentic-complex-host-socket', '\\\\.\\pipe\\p']);
  } finally {
    s.done();
  }
});

test('the preview rendezvous goes last, after the socket; never without one', () => {
  const s = setup('');
  try {
    const args = (platform: 'mac' | 'windows' | undefined, previewRendezvous?: string) => rendererArguments({ config: s.config,
      character: 'aster', parentPid: 42, startupPath: '/x', socketPath: '/r/avatar.sock', captureDir: '/p', settings: {}, state: {},
      platform, previewRendezvous });
    const flag = '--agentic-complex-preview-rendezvous';
    assert.deepEqual(args(undefined, 'local.agenticcomplex.companion.preview.42').slice(-4),
      ['--agentic-complex-host-socket', '/r/avatar.sock', flag, 'local.agenticcomplex.companion.preview.42']);
    assert.deepEqual(args('mac', 'n').slice(-2), [flag, 'n']);
    assert.deepEqual(args('windows', '\\\\.\\pipe\\agentic-complex-0-preview-42').slice(-2), [flag, '\\\\.\\pipe\\agentic-complex-0-preview-42']);
    assert.ok(!args('mac').includes(flag));
  } finally {
    s.done();
  }
});

test('the scene arguments: box passes a pack, stage the stage id, both only fullscreen', () => {
  const s = setup('');
  try {
    const scene = (id: string) => {
      mkdirSync(join(s.config.supportDir, 'scenes', id), { recursive: true });
      writeFileSync(join(s.config.supportDir, 'scenes', id, 'scene.json'), '{}');
      return join(s.config.supportDir, 'scenes', id, 'scene.json');
    };
    const args = (settings: Record<string, unknown>) => rendererArguments({ config: s.config, character: 'aster', parentPid: 42,
      startupPath: '/x', socketPath: '/r/avatar.sock', captureDir: '/p', settings, state: {} });
    const tail = (settings: Record<string, unknown>) => {
      const a = args(settings);
      return a.slice(a.indexOf('--agentic-complex-capture-dir') + 2, -2);
    };
    assert.deepEqual(tail({ scene_mode: 'box' }), []);
    scene('zone');
    const alpha = scene('alpha');
    scene('Upper');
    assert.deepEqual(tail({ scene_mode: 'box' }), ['--agentic-complex-scene-pack', alpha]);
    assert.deepEqual(tail({ scene_mode: 'box', scene_id: 'zone', scene_parallax: false }).slice(2),
      ['--agentic-complex-scene-parallax', '0']);
    assert.deepEqual(tail({ scene_mode: 'box', scene_id: 'Upper' }), []);
    assert.deepEqual(tail({ scene_mode: 'box', scene_id: '../scenes/alpha' }), []);
    assert.deepEqual(tail({ scene_mode: 'box', scene_id: 'missing' }), []);
    assert.deepEqual(tail({ scene_mode: 'box', viewport: 'window' }), []);
    assert.deepEqual(tail({ scene_mode: 'stage' }), ['--agentic-complex-scene-stage', 'charinfo']);
    assert.deepEqual(tail({ scene_mode: 'stage', viewport: 'window' }), []);
    assert.deepEqual(tail({ scene_mode: 'weird' }), []);
    assert.deepEqual(tail({}), []);
  } finally {
    s.done();
  }
});

test('on Windows, without an .app bundle, avatar_executable is required', async () => {
  const s = setup('process.exit(0);');
  try {
    const config = { ...s.config, avatarExecutable: null };
    const r = new RendererSupervisor({ config, settings: () => ({}), state: () => ({}), character: () => 'aster', link: null,
      captureDir: s.dir, platform: 'windows' });
    r.start();
    assert.deepEqual(r.state, { kind: 'failed', reason: 'config.json 没有 avatar_executable（Windows 上是 efw.exe 的路径）' });
    const mac = new RendererSupervisor({ config, settings: () => ({}), state: () => ({}), character: () => 'aster', link: null, captureDir: s.dir });
    mac.start();
    assert.deepEqual(mac.state, { kind: 'failed', reason: 'Info.plist 缺少 CFBundleExecutable' });
    assert.equal(s.count(), 0);
  } finally {
    s.done();
  }
});

test('without the renderer component it fails at once and never launches', async () => {
  const s = setup('process.exit(0);', { missing_components: { renderer: 'componentMissing' } });
  try {
    const r = s.supervisor();
    assert.equal(stateText(r.state), 'failed(缺 renderer 组件)');
    r.start();
    r.startIfStopped();
    await sleep(300);
    assert.equal(s.count(), 0);
    assert.equal(stateText(r.state), 'failed(缺 renderer 组件)');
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

test('exit 78 after `error: <code>: <detail>` fails with that code and the table\'s reason, tells the link and records host_exit', async () => {
  const s = setup(`console.error('error: pack_frame_missing: no vulkan\\\\frame.bin in C:\\\\lib\\\\aster');
process.exit(78);`);
  try {
    const { link, failures } = fakeLink(s.dir);
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), character: () => 'aster', link,
      captureDir: s.dir, prefix: s.prefix, timeScale: 0.01 });
    r.start();
    assert.ok(await until(5, () => r.state.kind === 'failed'));
    const failure = { code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in C:\\lib\\aster' };
    assert.deepEqual(r.state, { kind: 'failed', reason: '角色包缺少渲染数据文件（frame.bin）', ...failure });
    assert.deepEqual(r.loading, { kind: 'failed', message: '角色包缺少渲染数据文件（frame.bin）', ...failure });
    assert.deepEqual(failures, [['aster', failure]]);
    await flushLogs();
    const records = readFileSync(join(s.config.supportDir, 'logs/error.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(records.map((x) => [x.code, x.message, x.detail]),
      [['host_exit', 'status=78', 'error: pack_frame_missing: no vulkan\\frame.bin in C:\\lib\\aster']]);
  } finally {
    s.done();
  }
});

test('a failed startup status shows its code at once, tells the link, and is the exit\'s cause without an error line', async () => {
  const s = setup(`const path = process.argv[process.argv.indexOf('--agentic-complex-startup-status') + 1];
writeFileSync(path + '.t', JSON.stringify({ character: 'aster', code: 'expression_mapping_unadaptable', detail: 'player core: Unadaptable original expression mapping', pid: process.pid, schema: 'endfield-startup/v1', stage: 'failed' }));
renameSync(path + '.t', path);
setTimeout(() => process.exit(78), 1500);`);
  try {
    const { link, failures } = fakeLink(s.dir);
    const loading: unknown[] = [];
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), character: () => 'aster', link,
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
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), character: () => 'aster', link: null,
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

test('a link that is not listening fails the renderer with the link\'s code and its error as detail', () => {
  const s = setup(STAY);
  try {
    const startFailure = { code: 'pipe_in_use', detail: 'listen EADDRINUSE: address already in use /x' };
    const { link } = fakeLink(s.dir, { listening: false, startFailure });
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), character: () => 'aster', link,
      captureDir: s.dir, prefix: s.prefix });
    r.start();
    assert.deepEqual(r.state, { kind: 'failed', reason: '角色连接通道被另一个进程占用', ...startFailure });
    assert.equal(s.count(), 0);
  } finally {
    s.done();
  }
});

test('errorLineFailure: `error: <code>: <detail>` is a failure; any other error line is none', () => {
  assert.deepEqual(errorLineFailure('error: pack_frame_missing: no vulkan\\frame.bin in C:\\a: b'),
    { code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in C:\\a: b' });
  assert.deepEqual(errorLineFailure('error: load_failed'), { code: 'load_failed' });
  assert.equal(errorLineFailure('error: Invalid(reason: "unexpected_keys")'), null);
  assert.equal(errorLineFailure('error: Unprepared jsspsi/default/interact_sit_sp: entity:pot'), null);
});

test('a log that opens but whose size cannot be read fails like a log that does not open, and launches nothing', () => {
  const s = setup(STAY);
  const fstat = mock.method(fs, 'fstatSync', () => { throw new Error('EIO'); });
  syncBuiltinESMExports();
  try {
    const r = s.supervisor();
    assert.doesNotThrow(() => r.start());
    assert.equal(stateText(r.state), `failed(无法打开日志 ${join(s.config.supportDir, 'logs', 'avatar.log')})`);
    assert.equal(s.count(), 0);
  } finally {
    fstat.mock.restore();
    syncBuiltinESMExports();
    s.done();
  }
});

test('an exit on its own records host_exit with the last `error:` line of its output as the cause, past a long JSON report', async () => {
  const s = setup(`console.error('error: an earlier one');
console.log('error: Unprepared jsspsi/default/interact_sit_sp: entity:pot');
console.log(JSON.stringify({ clips: Array.from({ length: 20000 }, (_, i) => ({ i, error: 'none' })) }, null, 2));
process.exit(1);`);
  try {
    // An earlier run's line in avatar.log is not this run's cause.
    mkdirSync(join(s.config.supportDir, 'logs'), { recursive: true });
    writeFileSync(join(s.config.supportDir, 'logs', 'avatar.log'), 'error: from the run before\n');
    const r = s.supervisor(1);
    r.start();
    assert.ok(await until(10, () => r.state.kind !== 'running' && r.state.kind !== 'starting'), s.states.join(' '));
    await r.stop();
    await flushLogs();
    const records = readFileSync(join(s.config.supportDir, 'logs/error.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(records.map((x) => [x.component, x.code, x.message, x.detail, x.count]),
      [['host', 'host_exit', 'status=1', 'error: Unprepared jsspsi/default/interact_sit_sp: entity:pot', 1]]);
  } finally {
    s.done();
  }
});

test('crashes back off 1, 2, 4, 8 and fail after the fifth; a restart starts over', async () => {
  const s = setup('process.exit(1);');
  try {
    const r = s.supervisor();
    r.start();
    assert.ok(await until(10, () => r.state.kind === 'failed'), `${s.states}`);
    assert.deepEqual(s.states.filter((x) => x.startsWith('backoff')), ['backoff(1)', 'backoff(2)', 'backoff(4)', 'backoff(8)']);
    assert.equal(s.states.at(-1), 'failed(300 秒内崩溃 5 次)');
    // The crash loop's next try is 60 s (0.6 s here) away.
    await sleep(200);
    assert.equal(s.count(), 5);
    s.rewrite(STAY);
    await r.restart();
    assert.ok(await until(5, () => r.state.kind === 'running'), `${s.states}`);
    await r.stop();
    assert.equal(r.state.kind, 'stopped');
  } finally {
    s.done();
  }
});

test('after the crash loop it stays failed(crash_loop) with the next try\'s time and tries again once every 60 s', async () => {
  const s = setup('process.exit(1);');
  const r = s.supervisor();
  try {
    r.start();
    assert.ok(await until(10, () => r.state.kind === 'failed'), `${s.states}`);
    const failed = r.state as Extract<ChildState, { kind: 'failed' }>, at = Date.now();
    assert.equal(failed.code, 'crash_loop');
    assert.equal(s.count(), 5);
    // 60 s at timeScale 0.01.
    assert.ok(await until(10, () => s.count() === 6), `${s.states}`);
    assert.ok(await until(10, () => s.count() === 7), `${s.states}`);
    assert.ok(typeof failed.retryAt === 'number' && Math.abs(failed.retryAt - (at + 60_000)) < 5000, JSON.stringify(failed));
    assert.deepEqual(s.states.filter((x) => x.startsWith('backoff')), ['backoff(1)', 'backoff(2)', 'backoff(4)', 'backoff(8)']);
    assert.ok(s.states.filter((x) => x === 'failed(300 秒内崩溃 5 次)').length >= 2, `${s.states}`);
  } finally {
    await r.stop();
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
    await sleep(500);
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

test("readStartupStatus: a failed status's code and detail come with it, a bad detail is left out", () => {
  const dir = mkdtempSync(join(tmpdir(), 'startup-')), path = join(dir, 'startup.json');
  const read = (fields: Record<string, unknown>) => {
    writeFileSync(path, JSON.stringify({ character: 'aster', pid: 7, schema: 'endfield-startup/v1', stage: 'failed', ...fields }));
    return readStartupStatus(path, 7);
  };
  try {
    assert.deepEqual(read({}), { character: 'aster', stage: 'failed' });
    assert.deepEqual(read({ code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in C:\\a' }),
      { character: 'aster', stage: 'failed', code: 'pack_frame_missing', detail: 'no vulkan\\frame.bin in C:\\a' });
    assert.deepEqual(read({ code: 'load_failed', detail: 'x'.repeat(501) }), { character: 'aster', stage: 'failed', code: 'load_failed' });
    assert.deepEqual(read({ code: '', detail: 'x' }), { character: 'aster', stage: 'failed' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startup stages are followed and the ready status hides the loading panel', async () => {
  const s = setup(`const path = process.argv[process.argv.indexOf('--agentic-complex-startup-status') + 1];
const w = (stage) => { writeFileSync(path + '.t', JSON.stringify({ character: 'aster', pid: process.pid, schema: 'endfield-startup/v1', stage })); renameSync(path + '.t', path); };
w('loading_character');
setTimeout(() => w('preparing_graphics'), 300);
setTimeout(() => w('ready'), 600);
${STAY}`);
  try {
    const stages: string[] = [];
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), character: () => 'aster', link: null,
      captureDir: s.dir, prefix: s.prefix, onLoading: (l) => stages.push(l.kind === 'loading' ? l.stage : l.kind) });
    r.start();
    assert.ok(await until(5, () => stages.at(-1) === 'hidden'), `${stages}`);
    assert.deepEqual(stages, ['starting', 'loading_character', 'preparing_graphics', 'hidden']);
    assert.equal(r.state.kind, 'running');
    await r.stop();
    assert.equal(r.state.kind, 'stopped');
  } finally {
    s.done();
  }
});

test('a text-only character or none leaves the renderer stopped', async () => {
  const s = setup('process.exit(0);');
  try {
    const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), character: () => '', link: null, captureDir: s.dir });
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
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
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
      capabilities: ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings'], build: { version: 't' } });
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

test('host link: a new connection numbers its req from 1 again and does not inherit the last connection\'s placement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'l-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  await link.start();
  link.rendererStarted();
  const avatars: FakeAvatar[] = [];
  const attach = async () => {
    avatars.at(-1)?.close();
    assert.ok(await until(2, () => !link.connected));
    const a = new FakeAvatar(link, { replies: true });
    avatars.push(a);
    a.send({ type: 'hello', role: 'avatar', pid: 99 + avatars.length, protocol: 1, capabilities: ['ack', 'placement'] });
    assert.ok(await until(2, () => a.types().includes('fps_tier')), `${a.types()}`);
    return a;
  };
  try {
    const first = await attach();
    assert.ok(link.sendMoveWindow(1, 2));
    first.send({ type: 'placement', x: 10, y: 20, scale: 1.5, display_id: 1, reason: 'start' });
    assert.ok(await until(1, () => link.lastPlacement !== null && first.types().includes('move_window')));
    assert.deepEqual(first.got.map((m) => m.req ?? null), [null, 1, 2]);

    const second = await attach();
    assert.equal(link.hello?.pid, 101);
    assert.equal(link.lastPlacement, null, 'the closed renderer\'s placement is not this one\'s');
    assert.equal(((await call2(link, 'avatar.state')) as { value: { scale: number } }).value.scale, 1);
    assert.ok(link.sendSetPlacement({ scale: 1.25 }));
    assert.ok(await until(1, () => second.types().includes('set_placement')));
    assert.deepEqual(second.got.map((m) => [m.type, m.req ?? null]), [['hello', null], ['fps_tier', 1], ['set_placement', 2]]);
    second.send({ type: 'placement', x: 5, y: 6, scale: 1.25, display_id: 1, reason: 'set_placement' });
    assert.ok(await until(1, () => link.lastPlacement?.scale === 1.25));

    second.close();
    assert.ok(await until(2, () => !link.connected));
    assert.equal(link.lastPlacement, null, 'no placement without a renderer');
  } finally {
    for (const a of avatars) a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host link: stats belong to their connection; the next renderer and a dropped one leave none', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  await link.start();
  link.rendererStarted();
  const avatars: FakeAvatar[] = [];
  const attach = async () => {
    avatars.at(-1)?.close();
    assert.ok(await until(2, () => !link.connected));
    const a = new FakeAvatar(link, { replies: true });
    avatars.push(a);
    a.send({ type: 'hello', role: 'avatar', pid: 99 + avatars.length, protocol: 1, capabilities: [] });
    assert.ok(await until(2, () => link.hello?.pid === 99 + avatars.length));
    return a;
  };
  try {
    const first = await attach();
    first.send({ type: 'stats', fps: 60, frame_ms_p95: 17.5, gpu_ms: 3, gpu_load: null });
    assert.ok(await until(1, () => link.lastStats?.fps === 60));
    const second = await attach();
    assert.equal(link.lastStats, null, 'the closed renderer\'s stats are not this one\'s');
    second.send({ type: 'stats', fps: 30, frame_ms_p95: null, gpu_ms: null, gpu_load: null });
    assert.ok(await until(1, () => link.lastStats?.fps === 30));
    second.close();
    assert.ok(await until(2, () => !link.connected));
    assert.equal(link.lastStats, null, 'no stats without a renderer');
  } finally {
    for (const a of avatars) a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host link: cursor, pointer and point_at, the paused tier, and trace, receipts and motion requests forwarded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'c-'));
  let at = { x: 1150, y: 1200 };
  const traces: unknown[] = [], receipts: Record<string, unknown>[] = [], motions: unknown[] = [], lines: string[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => lines.push(l), cursor: () => at, traceEpoch: () => 77,
    onTrace: (e) => traces.push(e), onBehaviorReceipt: (r) => receipts.push(r), onMotionRequest: (m) => motions.push(m) });
  await link.start();
  link.rendererStarted();
  const avatar = new FakeAvatar(link, { replies: true });
  try {
    avatar.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, capabilities: ['pointer', 'motion_requests', 'turn_generation'] });
    assert.ok(await until(2, () => avatar.types().includes('fps_tier')));
    assert.deepEqual(avatar.got[0]!.capabilities, ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings',
      'trace', 'behavior_receipt', 'pointer', 'motion_requests']);
    assert.equal(avatar.got[0]!.trace_epoch, 77);
    // No cursor before a window_frame; then window points, `hit` on her global capsule.
    await sleep(200);
    assert.ok(!avatar.types().includes('cursor'));
    avatar.send({ type: 'window_frame', frame: { x: 1000, y: 1000, w: 300, h: 400 }, viewport: 'window' });
    avatar.send({ type: 'hit_capsules', space: 'global', capsules: [{ a: [1150, 1100], b: [1150, 1300], r: 40 }] });
    const cursors = () => avatar.got.filter((m) => m.type === 'cursor');
    assert.ok(await until(1, () => cursors().some((m) => m.hit === true)), JSON.stringify(cursors()));
    assert.deepEqual(cursors().find((m) => m.hit === true), { v: 1, type: 'cursor', x: 150, y: 200, inside: true, hit: true });
    assert.ok(await until(1, () => avatar.got.some((m) => m.type === 'pointer' && m.hover_ms as number > 0)));
    // Switching pins `hit` false; still, `cursor` goes out at least every 100 ms.
    link.sendSetCharacter('cedar', null);
    const before = cursors().length;
    await sleep(350);
    assert.ok(cursors().length - before >= 2, `${cursors().length - before} cursors in 0.35 s`);
    assert.equal(cursors().at(-1)!.hit, false);
    at = { x: 0, y: 0 };
    assert.ok(await until(1, () => cursors().at(-1)!.inside === false));

    assert.ok(link.sendPointAt('n1', { x: -40, y: 100, w: 200, h: 60 }));
    assert.ok(link.stopSpeech(7));
    assert.ok(link.setSystemPaused(true));
    assert.ok(await until(1, () => avatar.got.some((m) => m.type === 'fps_tier' && m.tier === 'paused')));
    assert.ok(link.setSystemPaused(false));
    assert.ok(await until(1, () => avatar.got.filter((m) => m.type === 'fps_tier').at(-1)!.tier === 'interactive'));
    assert.deepEqual(avatar.got.find((m) => m.type === 'point_at'), { v: 1, type: 'point_at', nudge_id: 'n1', kind: 'alert',
      rect: { x: -40, y: 100, w: 200, h: 60 } });
    assert.deepEqual(avatar.got.find((m) => m.type === 'stop_speech'), { v: 1, type: 'stop_speech', reason: 'barge_in', turn_generation: 7 });

    const event = { v: 1, producer: 'avatar', producer_epoch: 77, seq: 1, kind: 'k', event_id: 'e', trace_id: 't', t_wall: 'w', status: 'ok',
      t_mono_ms: 5, attrs: {} };
    avatar.send({ type: 'trace', events: [event] });
    avatar.send({ type: 'behavior_receipt', behavior_id: 'b-1', phase: 'running', reason: null, at_ms: 1, turn_generation: 3 });
    avatar.send({ type: 'behavior_receipt', behavior_id: 'b-2', phase: 'blocked', reason: 'x', at_ms: 1 });
    avatar.send({ type: 'motion_request', request_id: 'mr-0123456789abcdef', behavior_id: 'b-1', kind: 'walk', seconds: 3,
      geometry: { to: [-1.2, 0], end_yaw: 0 } });
    assert.ok(await until(1, () => motions.length === 1));
    assert.deepEqual(traces, [[event]]);
    assert.deepEqual(receipts, [{ behavior_id: 'b-1', phase: 'running', reason: null, at_ms: 1, turn_generation: 3 }]);
    assert.ok(lines.includes('rejected type=behavior_receipt why=turn_generation'), lines.join('\n'));
    // The open behavior ends as connection_lost with the link.
    avatar.close();
    assert.ok(await until(2, () => receipts.length === 2));
    assert.deepEqual({ ...receipts[1], at_ms: 0 }, { behavior_id: 'b-1', phase: 'cancelled', reason: 'connection_lost', at_ms: 0, turn_generation: 3 });
  } finally {
    avatar.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host link: characterSwitching while a set_character waits for its reply; lastCursorHit is the last cursor sent\'s hit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'h-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {}, cursor: () => ({ x: 1150, y: 1200 }) });
  await link.start();
  link.rendererStarted();
  const avatar = new FakeAvatar(link, { replies: true });
  try {
    assert.equal(link.characterSwitching, false);
    assert.equal(link.lastCursorHit, false);
    avatar.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: [] });
    assert.ok(await until(2, () => avatar.types().includes('fps_tier')));
    avatar.send({ type: 'window_frame', frame: { x: 1000, y: 1000, w: 300, h: 400 }, viewport: 'window' });
    avatar.send({ type: 'hit_capsules', space: 'global', capsules: [{ a: [1150, 1100], b: [1150, 1300], r: 40 }] });
    const cursors = () => avatar.got.filter((m) => m.type === 'cursor');
    assert.ok(await until(1, () => link.lastCursorHit));
    assert.ok(await until(1, () => cursors().at(-1)?.hit === true), JSON.stringify(cursors().at(-1)));
    link.sendSetCharacter('cedar', null);
    assert.equal(link.characterSwitching, true);
    // Switching sends `hit` false.
    assert.ok(await until(1, () => !link.lastCursorHit));
    assert.ok(await until(1, () => cursors().at(-1)?.hit === false), JSON.stringify(cursors().at(-1)));
    avatar.send({ type: 'character_changed', id: 'cedar', ms: 100 });
    assert.ok(await until(1, () => !link.characterSwitching));
    avatar.send({ type: 'hit_capsules', space: 'global', capsules: [{ a: [1150, 1100], b: [1150, 1300], r: 40 }] });
    assert.ok(await until(1, () => link.lastCursorHit));
    avatar.close();
    assert.ok(await until(2, () => !link.connected));
    assert.equal(link.lastCursorHit, false);
  } finally {
    avatar.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host link: character_change_failed\'s detail and the hello\'s fallback reach the character events; a renderer failure is a failed event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'h-'));
  const lines: string[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (line) => lines.push(line) });
  await link.start();
  link.rendererStarted();
  const events: unknown[] = [];
  link.on((e) => { if (e.kind === 'character') events.push(e.event); });
  const avatar = new FakeAvatar(link, { replies: true });
  try {
    avatar.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: [],
      fallback: { requested: 'birch', code: 'invalid_persona_or_lore', detail: 'persona.json: bad json' } });
    assert.ok(await until(2, () => events.length === 1));
    assert.deepEqual(events[0], { kind: 'current', id: 'aster', fallback: { requested: 'birch', code: 'invalid_persona_or_lore', detail: 'persona.json: bad json' } });
    link.sendSetCharacter('cedar', null);
    avatar.send({ type: 'character_change_failed', id: 'cedar', reason: 'load_failed', detail: 'Step(cedar): missing clip idle' });
    assert.ok(await until(2, () => events.length === 2));
    assert.deepEqual(events[1], { kind: 'failed', id: 'cedar', reason: 'load_failed', detail: 'Step(cedar): missing clip idle' });
    link.rendererFailed('birch', { code: 'pack_frame_missing', detail: 'no frame.bin' });
    assert.deepEqual(events[2], { kind: 'failed', id: 'birch', reason: 'pack_frame_missing', detail: 'no frame.bin' });
  } finally {
    avatar.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host link: a set_character the renderer does not answer within C3's 20 s is switch_timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'h-'));
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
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
    const link = new HostLink({ path: join(dir, 'run/avatar.sock'), transport: 'unix', pid: 1, build: {}, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
    await link.start();
    assert.deepEqual(link.startFailure, { code: 'pipe_in_use', detail: 'listen EADDRINUSE: address already in use /x/avatar.sock' });
    listen.mock.restore();
    const long = new HostLink({ path: join(dir, 'x'.repeat(120)), transport: 'unix', pid: 1, build: {}, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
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
      this.send({ type: 'pipeline', renderer: 'd3d11', clip: 'idle' });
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
  const link = new HostLink({ path, transport: 'pipe', pid: 4242, build: { version: 't' },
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
      capabilities: ['capsules_global', 'watchdog', 'actions', 'keep_clear', 'action_loop', 'layers', 'mod_settings'], build: { version: 't' } });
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

test('pipe link: after stop it dials no more', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p-'));
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\e6b-test-${process.pid}-${Date.now()}` : join(dir, 'avatar.pipe');
  const link = new HostLink({ path, transport: 'pipe', pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  const renderer = new PipeRenderer(path, () => 1);
  try {
    await link.start();
    link.rendererStarted();
    await sleep(200);
    link.stop();
    await renderer.listen();
    await sleep(1200);
    assert.equal(renderer.got.length, 0);
    assert.ok(!link.connected);
  } finally {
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
  const link = new HostLink({ path, transport: 'pipe', pid: 4242, build: {}, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
  const r = new RendererSupervisor({ config: s.config, settings: () => ({}), state: () => ({}), character: () => 'aster', link,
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

test('HostLinkTests+PlacementAndHit: set_placement and move_window carry a req; set_placement needs `placement`', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'l-'));
  const lines: string[] = [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => lines.push(l) });
  await link.start();
  link.rendererStarted();
  const avatars: FakeAvatar[] = [];
  const connectV9 = async (capabilities: string[]) => {
    avatars.at(-1)?.close();
    assert.ok(await until(2, () => !link.connected));
    const a = new FakeAvatar(link, { replies: true });
    avatars.push(a);
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, capabilities });
    assert.ok(await until(2, () => a.types().includes('fps_tier')), `${a.types()}`);
    return a;
  };
  try {
    assert.equal(link.sendSetPlacement({ x: 1200, y: 70 }), false, 'no avatar yet');
    const plain = await connectV9(['ack']);
    assert.equal(link.sendSetPlacement({ x: 1200, y: 70, scale: 1 }), false, 'the avatar does not list placement');
    assert.ok(link.sendMoveWindow(100, 24));
    assert.ok(await until(1, () => plain.types().includes('move_window')));
    assert.equal(plain.got.find((m) => m.type === 'fps_tier')?.req, 1);
    assert.deepEqual(plain.got.find((m) => m.type === 'move_window'), { v: 1, type: 'move_window', x: 100, y: 24, req: 2 });

    const v9 = await connectV9(['ack', 'placement']);
    v9.replies = false;
    assert.equal(link.sendSetPlacement({ x: 1200 }), false, 'x and y go together');
    assert.equal(link.sendSetPlacement({}), false, 'at least one field');
    assert.ok(link.sendSetPlacement({ x: 1200, y: 70 }));
    assert.ok(link.sendSetPlacement({ scale: 1.5 }));
    assert.ok(link.sendSetPlacement({ ground: 64 }));
    assert.ok(await until(1, () => v9.got.filter((m) => m.type === 'set_placement').length === 3));
    const [move, resize, ground] = v9.got.filter((m) => m.type === 'set_placement');
    assert.deepEqual([move, resize, ground], [{ v: 1, type: 'set_placement', x: 1200, y: 70, req: 2 },
      { v: 1, type: 'set_placement', scale: 1.5, req: 3 }, { v: 1, type: 'set_placement', ground: 64, req: 4 }]);
    v9.send({ type: 'ack', req: 2, ok: true });
    v9.send({ type: 'ack', req: 3, ok: false, error: 'busy' });
    assert.ok(await until(1, () => lines.some((l) => l.includes('ack type=set_placement req=3 error=busy'))), lines.join('\n'));

    const bare = await connectV9(['placement']);
    assert.ok(link.sendSetPlacement({ scale: 0.75 }));
    assert.ok(link.sendMoveWindow(5, 6));
    assert.ok(await until(1, () => bare.types().includes('move_window')));
    assert.deepEqual(bare.got.filter((m) => ['set_placement', 'move_window'].includes(m.type)).map((m) => m.type), ['set_placement', 'move_window']);

    // A rejected placement is logged and not kept.
    bare.send({ type: 'placement', x: 1200, y: 70, display_id: 1, reason: 'drag' });
    bare.send({ type: 'placement', x: 1200.5, y: 70, scale: 1.25, display_id: 69733248, reason: 'drag' });
    assert.ok(await until(1, () => link.lastPlacement !== null));
    assert.deepEqual(link.lastPlacement, { v: 1, type: 'placement', x: 1200.5, y: 70, scale: 1.25, display_id: 69733248, reason: 'drag' });
    assert.deepEqual(lines.filter((l) => l.startsWith('rejected type=placement')), ['rejected type=placement why=missing_field']);
  } finally {
    for (const a of avatars) a.close();
    link.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host link: uses defaultCharacter instead of aster fallback, skips cursor polling while hidden, and clamps non-free yaw symmetrically to [-90, 90]', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-fixes-'));
  let cursorReads = 0;
  const link = new HostLink({
    ...linkEnd(dir), pid: 4242, build: { version: 't' },
    defaultCharacter: () => 'birch',
    cursor: () => { cursorReads += 1; return { x: 1100, y: 1100 }; },
    fps: () => ({ userFps: 60, batteryLow: true }), log: () => {},
    offers: ['render_live'],
  });
  await link.start();
  link.rendererStarted();
  const a = new FakeAvatar(link, { replies: true });
  try {
    a.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, capabilities: ['ack', 'render_live'] });
    assert.ok(await until(2, () => a.types().includes('fps_tier')));
    assert.equal(link.currentCharacter, 'birch', 'falls back to defaultCharacter instead of hardcoded aster');
    a.send({ type: 'window_frame', frame: { x: 1000, y: 1000, w: 300, h: 400 }, viewport: 'window' });
    assert.ok(await until(1, () => cursorReads > 0));
    link.setVisible(false);
    const readsAtHide = cursorReads;
    await sleep(120);
    assert.equal(cursorReads, readsAtHide, 'skips 60Hz cursor polling while hidden');

    // Without camera_free, yaw is clamped symmetrically to [-90, 90].
    assert.ok(link.sendSetRender({ camera: { yaw: 150, pitch: 0 } }));
    assert.ok(link.sendSetRender({ camera: { yaw: -150, pitch: 0 } }));
    assert.ok(await until(1, () => a.got.filter((m) => m.type === 'set_render').length === 2));
    const renders = a.got.filter((m) => m.type === 'set_render');
    assert.deepEqual(renders.map((r) => (r.camera as { yaw: number }).yaw), [90, -90]);
  } finally {
    a.close();
    link.stop();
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

test('a project only adds the room to the same avatar process and clears it on disable or removal', async () => {
  const s = setup('');
  const support = s.config.supportDir;
  const project = join(support, 'scene-projects', 'inn');
  const geometry = join(project, 'geometry');
  const data = join(geometry, 'aster', 'base', 'interaction');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'stage.json'), JSON.stringify({ box: { aspect: 1.5, height_fraction: 1, floor_v: 0.1 } }));
  writeFileSync(join(project, 'scene.json'), JSON.stringify({ label: 'Inn', character: 'aster' }));
  const evidence = join(s.dir, 'stage-starts');
  s.rewrite(`appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({
    args: process.argv.slice(2), root: process.env.AAC_STAGE_ROOT,
  }) + '\\n');` + STAY);
  const settings = { scene_mode: 'box', scene_id: 'studio:inn', plugins: { scene_studio: false } };
  const renderer = new RendererSupervisor({
    config: s.config, character: () => 'aster', prefix: s.prefix, link: null, captureDir: s.dir,
    settings: () => settings, state: () => ({ last_appearance: { aster: 'silk' }, hidden_layers: { aster: ['coat'] } }),
  });
  const launched = async (n: number) => {
    assert.ok(await until(6, () => existsSync(evidence) && readFileSync(evidence, 'utf8').trim().split('\n').length === n));
    const { args, root } = JSON.parse(readFileSync(evidence, 'utf8').trim().split('\n')[n - 1]!) as { args: string[]; root?: string };
    // Each startup-status path is intentionally unique.
    args.splice(args.indexOf('--agentic-complex-startup-status'), 2);
    return { args, root };
  };
  try {
    renderer.start();
    const off = await launched(1);
    assert.equal(off.root, undefined);
    assert.equal(off.args[off.args.indexOf('--agentic-complex-appearance') + 1], 'silk');
    assert.equal(off.args[off.args.indexOf('--agentic-complex-hidden-layers') + 1], 'coat');
    settings.plugins.scene_studio = true;
    await renderer.restart();
    const on = await launched(2);
    assert.equal(on.root, geometry);
    assert.deepEqual(on.args.splice(on.args.indexOf('--agentic-complex-scene-stage'), 2), ['--agentic-complex-scene-stage', 'inn']);
    assert.deepEqual(on.args, off.args);
    settings.plugins.scene_studio = false;
    await renderer.restart();
    assert.deepEqual(await launched(3), off);
    settings.plugins.scene_studio = true;
    rmSync(join(data, 'stage.json'));
    await renderer.restart();
    assert.deepEqual(await launched(4), off);
  } finally {
    await renderer.stop();
    s.done();
  }
});
