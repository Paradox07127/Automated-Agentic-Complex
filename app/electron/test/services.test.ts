// ServiceSupervisor: a service's command lines under `ssh` and `local`, its port checks, backoff, restart and stop, and the
// remote start script. The wrapper is a Node script run with process.execPath as `python`; no ssh starts and no host is reached.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Config } from '../src/common/config.ts';
import { type SlotState } from '../src/common/runtime.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { until } from './wait.ts';
import { SERVICE_TIMING, type ServiceOptions, ServiceSupervisor, tunnelArguments } from '../src/main/services/supervisor.ts';

/** Appends its arguments and working directory as one JSON line to ARGS, then stays until SIGTERM; exits 255 at once with
 *  `crash`, 127 with `exit127`; as parent_watch.py when its command cannot start, says so on stderr and exits 127 with
 *  `missing`, 126 with `unrunnable`; with `listen` and a `--port P` among its arguments, listens on 127.0.0.1:P after LISTEN_DELAY ms; like a
 *  connected ssh, listens on the port of an `-L` among its arguments after LISTEN_DELAY ms unless `handshake`. */
const WATCHER = String.raw`
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.TUNNEL_ARGS, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
const cannot = { missing: 127, unrunnable: 126 }[process.env.TUNNEL_MODE];
if (cannot !== undefined) {
  process.stderr.write('parent_watch: cannot run: ' + args[args.indexOf('--') + 1] + '\n');
  process.exitCode = cannot;
  return;
}
console.log('watcher up');
console.error('watcher err');
if (process.env.TUNNEL_MODE === 'crash') process.exit(255);
if (process.env.TUNNEL_MODE === 'exit127') process.exit(127);
const listen = (p) => setTimeout(() => require('node:net').createServer().listen(p, '127.0.0.1'), Number(process.env.LISTEN_DELAY ?? 0));
const port = args.indexOf('--port');
if (process.env.TUNNEL_MODE === 'listen' && port >= 0) listen(Number(args[port + 1]));
const forward = args.indexOf('-L');
if (process.env.TUNNEL_MODE !== 'handshake' && forward >= 0) listen(Number(args[forward + 1].split(':')[1]));
setInterval(() => {}, 1000);
`;

// The fake python is node, which takes no `-I -B`: the spawns run as on macOS on every host.
const supervisor = (o: Omit<ServiceOptions, 'id'> & { id?: ServiceOptions['id'] }) => new ServiceSupervisor({ id: 'tts', platform: 'mac', ...o });

const text = (s: SlotState) => (s.kind === 'backoff' ? `backoff(${s.seconds})` : s.kind === 'failed' ? `failed(${s.reason})` : s.kind);

function hold(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }));
  });
}

async function freePort(): Promise<number> {
  const { server, port } = await hold();
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

type Record_ = Record<string, unknown>;

function setup(o: { tts?: Record_; mode?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'services-')), support = join(dir, 's');
  mkdirSync(support);
  const watcher = join(dir, 'parent_watch.cjs'), args = join(dir, 'args.jsonl');
  writeFileSync(watcher, WATCHER);
  process.env.TUNNEL_ARGS = args;
  process.env.TUNNEL_MODE = o.mode ?? 'stay';
  const configPath = join(dir, 'config.json');
  const write = (tts: Record_, services: Record_ = {}) => {
    writeFileSync(configPath, JSON.stringify({ characters: [{ id: 'aster', name: '示例甲', avatar_app: join(dir, 'Avatar.app') }], agentd_dir: dir, python: process.execPath, agentd_port: 48810,
      support_dir: support, agentd_state_dir: join(dir, 'state'), voice_provider: 'gsv_remote',
      services: { tts: { mode: 'ssh', url: 'http://127.0.0.1:9880', ssh_host: 'gpu-box', ...tts }, ...services } }));
    return loadConfig(configPath);
  };
  const config = write(o.tts ?? {});
  const seen: string[] = [];
  const onStatus: ServiceOptions['onStatus'] = (v) => { if (v.state !== null && text(v.state) !== seen.at(-1)) seen.push(text(v.state)); };
  // Whole lines only: the watcher may be in the middle of appending one.
  const launches = () => (existsSync(args) ? readFileSync(args, 'utf8').split('\n').slice(0, -1).map((l) => (JSON.parse(l) as { args: string[] }).args) : []);
  const cwds = () => (existsSync(args) ? readFileSync(args, 'utf8').split('\n').slice(0, -1).map((l) => (JSON.parse(l) as { cwd: string }).cwd) : []);
  const servicesLog = () => (existsSync(join(support, 'logs/services.log')) ? readFileSync(join(support, 'logs/services.log'), 'utf8') : '');
  return { dir, support, watcher, config, write, seen, onStatus, launches, cwds, servicesLog, cleanup: async () => {
    // A log write still in flight creates its file under logs/ while rmSync runs (ENOTEMPTY).
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  } };
}

test('on Windows a port held by ssh.exe is external and one held by another image fails the tunnel', async () => {
  const { server, port } = await hold();
  try {
    for (const [command, seen] of [['ssh.exe', 'external'], ['node.exe', `failed(端口 ${port} 被占用)`]]) {
      const s = setup({ tts: { url: `http://127.0.0.1:${port}` } });
      const tunnel = supervisor({ config: s.config, watcherScript: s.watcher, platform: 'windows',
        listeners: async () => [{ pid: 1, uid: undefined, command }], onStatus: s.onStatus });
      try {
        tunnel.start();
        assert.ok(await until(5, () => s.seen.length === 1), s.seen.join('\n'));
        assert.deepEqual([s.seen, s.launches()], [[seen], []]);
      } finally {
        await tunnel.stop();
        await s.cleanup();
      }
    }
  } finally {
    server.close();
  }
});

test('a launch spawn refuses at once (a NUL in python) leaves the service failed, not starting', async () => {
  const s = setup();
  const port = await freePort();
  const config = { ...s.write({ url: `http://127.0.0.1:${port}` }), python: `${process.execPath}\u0000` };
  const tunnel = supervisor({ config, watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(5, () => s.seen.length === 2), s.seen.join('\n'));
    assert.deepEqual(s.seen, ['starting', `failed(无法启动程序：${process.execPath}\u0000)`]);
    assert.equal(tunnel.view.detail, null, 'the reason is not repeated as the detail');
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('a mode change or stop ends the url checks and the view reads null again', async () => {
  const { server, port } = await hold();
  let checks = 0;
  server.on('connection', (socket) => { checks += 1; socket.destroy(); });
  const s = setup({ tts: { mode: 'url', url: `http://127.0.0.1:${port}` } });
  const service = supervisor({ config: s.config, watcherScript: s.watcher, timeScale: 0.002 });
  const period = SERVICE_TIMING.urlRecheck * 1000 * 0.002;
  try {
    service.start();
    assert.ok(await until(5, () => checks >= 2), `checks ${checks}`);
    await service.restart(s.write({ mode: 'off', url: `http://127.0.0.1:${port}` }));
    assert.equal(service.view.reachable, null);
    const atOff = checks;
    await new Promise((r) => setTimeout(r, period * 4));
    assert.equal(checks, atOff, 'off checks nothing');
    await service.restart(s.write({ mode: 'url', url: `http://127.0.0.1:${port}` }));
    assert.ok(await until(5, () => service.view.reachable === true));
    await service.stop();
    assert.equal(service.view.reachable, null);
    const atStop = checks;
    await new Promise((r) => setTimeout(r, period * 4));
    assert.equal(checks, atStop, 'a stopped service checks nothing');
  } finally {
    server.close();
    await service.stop();
    await s.cleanup();
  }
});

test('ssh runs parent_watch.py with this pid around ssh, logs to services.log by id, and stop ends it', async () => {
  const s = setup();
  const port = await freePort();
  const config = s.write({ url: `http://127.0.0.1:${port}` });
  const tunnel = supervisor({ config, watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().length === 1), s.seen.join('\n'));
    assert.deepEqual(s.launches()[0], ['--parent-pid', String(process.pid), '--', ...tunnelArguments('gpu-box', [port], 'mac')]);
    assert.equal(typeof tunnel.pid, 'number');
    assert.deepEqual(tunnel.view, { mode: 'ssh', state: { kind: 'running' }, pid: tunnel.pid, detail: null, reachable: null });
    assert.ok(await until(5, () => /tts: watcher up\n/.test(s.servicesLog()) && /tts: watcher err\n/.test(s.servicesLog())), s.servicesLog());
    if (process.platform !== 'win32') assert.equal(statSync(join(s.support, 'logs/services.log')).mode & 0o777, 0o600);
    await tunnel.stop();
    assert.deepEqual([tunnel.state, tunnel.pid], [{ kind: 'stopped' }, undefined]);
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('end and stop abort a remote ensure still running before the remote stop; the abort is not left as the detail', async () => {
  const s = setup();
  const port = await freePort();
  const config = s.write({ url: `http://127.0.0.1:${port}`, start_script: '/opt/tts/ensure.sh' });
  const asked: string[] = [];
  const tunnel = supervisor({ config, watcherScript: s.watcher, onStatus: s.onStatus,
    remote: (_host, _script, action, signal) => {
      asked.push(action);
      if (action !== 'ensure') return Promise.resolve({ ok: true, line: 'stopped' });
      return new Promise((resolve) => {
        const late = setTimeout(() => { asked.push('ensure done'); resolve({ ok: true, line: 'ready' }); }, 2000);
        signal?.addEventListener('abort', () => { clearTimeout(late); asked.push('ensure aborted'); resolve({ ok: false, line: 'fail aborted' }); });
      });
    } });
  try {
    const ensuring = tunnel.begin();
    assert.ok(await until(5, () => asked.length === 1));
    assert.deepEqual(await tunnel.end(), { ok: true, line: 'stopped' });
    assert.deepEqual(await ensuring, { ok: false, error: 'ensure_failed', line: 'fail aborted' });
    assert.deepEqual(asked, ['ensure', 'ensure aborted', 'stop']);
    assert.equal(tunnel.view.detail, null);
    const again = tunnel.begin();
    assert.ok(await until(5, () => asked.length === 4));
    await tunnel.stop();
    assert.deepEqual(await again, { ok: false, error: 'ensure_failed', line: 'fail aborted' });
    assert.deepEqual(asked.slice(3), ['ensure', 'ensure aborted']);
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('a crashing service restarts after 1, 2, 4, 8 s and fails at the 5th crash in 300 s', async () => {
  const s = setup({ mode: 'crash' });
  const port = await freePort();
  const config = s.write({ url: `http://127.0.0.1:${port}` });
  // Scaled so the 300 s crash window holds the five crashes.
  const tunnel = supervisor({ config, watcherScript: s.watcher, timeScale: 0.01, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(20, () => tunnel.state.kind === 'failed'), s.seen.join('\n'));
    assert.deepEqual(s.seen.filter((x) => !['starting', 'running'].includes(x)),
      ['backoff(1)', 'backoff(2)', 'backoff(4)', 'backoff(8)', 'failed(300 秒内崩溃 5 次)']);
    assert.equal(s.launches().length, 5);
    // The crash loop is tried again 60 s (0.6 s here) later.
    assert.ok(await until(10, () => s.launches().length === 6), s.seen.join('\n'));
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('a local command that cannot start fails at once with the reason and is not restarted; its own exit 127 is a crash', async () => {
  for (const [mode, seen] of [['missing', 'failed(未找到可执行程序：/opt/tts/serve)'], ['unrunnable', 'failed(缺少运行权限：/opt/tts/serve)'],
    ['exit127', 'backoff(1)']] as const) {
    const s = setup({ mode });
    const port = await freePort();
    const config = s.write({ mode: 'local', url: `http://127.0.0.1:${port}`, ssh_host: '', command: ['/opt/tts/serve', '--port', String(port)] });
    // A restart would follow 10 ms after a crash.
    const service = supervisor({ config, watcherScript: s.watcher, timeScale: 0.01, onStatus: s.onStatus });
    try {
      service.start();
      assert.ok(await until(5, () => s.seen.length === 2), s.seen.join('\n'));
      await new Promise((r) => setTimeout(r, 300));
      if (mode === 'exit127') {
        assert.deepEqual(s.seen.slice(0, 2), ['starting', seen]);
        assert.ok(s.launches().length > 1, 'restarted');
        continue;
      }
      assert.deepEqual([s.seen, s.launches().length], [['starting', seen], 1]);
      assert.equal(service.view.detail, null, 'the reason is not repeated as the detail');
    } finally {
      await service.stop();
      await s.cleanup();
    }
  }
});

test('stop during the backoff cancels the restart', async () => {
  const s = setup({ mode: 'crash' });
  const port = await freePort();
  const config = s.write({ url: `http://127.0.0.1:${port}` });
  const tunnel = supervisor({ config, watcherScript: s.watcher, timeScale: 0.05, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(10, () => tunnel.state.kind === 'backoff'), s.seen.join('\n'));
    await tunnel.stop();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([s.seen, s.launches().length], [['starting', 'backoff(1)', 'stopped'], 1]);
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('a port held by something other than this user\'s ssh fails the tunnel; none listed counts as untrusted', async () => {
  const { server, port } = await hold();
  const uid = process.getuid?.();
  try {
    for (const listed of [[{ pid: 1, uid, command: 'node' }], [{ pid: 1, uid: -1, command: 'ssh' }], []]) {
      const s = setup({ tts: { url: `http://127.0.0.1:${port}` } });
      const tunnel = supervisor({ config: s.config, watcherScript: s.watcher, listeners: async () => listed, onStatus: s.onStatus });
      try {
        tunnel.start();
        assert.ok(await until(5, () => s.seen.length === 1), s.seen.join('\n'));
        assert.deepEqual([s.seen, s.launches()], [[`failed(端口 ${port} 被占用)`], []]);
      } finally {
        await tunnel.stop();
        await s.cleanup();
      }
    }
  } finally {
    server.close();
  }
});

test('a service a plug-in owns runs only while that plug-in is on; a service no plug-in owns runs with every plug-in off', async () => {
  const s = setup();
  const port = await freePort(), llmPort = await freePort();
  const motion = { mode: 'ssh', url: `http://127.0.0.1:${port}`, ssh_host: 'motion-box' };
  const llm = { mode: 'ssh', url: `http://127.0.0.1:${llmPort}`, ssh_host: 'llm-box' };
  const withPlugins = (on: boolean): Config => {
    const c = s.write({ mode: 'off' }, { motion, llm });
    return { ...c, plugins: Object.fromEntries(Object.keys(c.plugins).map((k) => [k, k === 'motion_generation' && on])) as Config['plugins'] };
  };
  const tunnel = supervisor({ id: 'motion', config: withPlugins(false), watcherScript: s.watcher, onStatus: s.onStatus });
  const other = supervisor({ id: 'llm', config: withPlugins(false), watcherScript: s.watcher, onStatus: () => {} });
  try {
    tunnel.start();
    other.start();
    assert.ok(await until(10, () => other.state.kind === 'running'), 'llm runs with every plug-in off');
    assert.deepEqual([tunnel.state.kind, s.launches().filter((a) => a.at(-1) === 'motion-box').length], ['stopped', 0]);
    await tunnel.restart(withPlugins(true));
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().some((a) => a.at(-1) === 'motion-box')), s.seen.join('\n'));
    await tunnel.restart(withPlugins(false));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([tunnel.state.kind, tunnel.record.mode], ['stopped', 'ssh']);
  } finally {
    await tunnel.stop();
    await other.stop();
    await s.cleanup();
  }
});

test('a second save made while the first save\'s restart still halts wins: A, then B, then A again runs A', async () => {
  const s = setup();
  const port = await freePort();
  const a = s.write({ url: `http://127.0.0.1:${port}` }), b = s.write({ url: `http://127.0.0.1:${port}`, ssh_host: 'other-box' });
  const tunnel = supervisor({ config: a, watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().length === 1), s.seen.join('\n'));
    await Promise.all([tunnel.restartIfChanged(b), tunnel.restartIfChanged(a)]);
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().length === 2), s.seen.join('\n'));
    assert.deepEqual([s.launches().at(-1)!.at(-1), tunnel.record.ssh_host], ['gpu-box', 'gpu-box']);
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('a save that changes only voice_provider starts the voice service it now speaks through and stops the one it left', async () => {
  const s = setup();
  const port = await freePort();
  const c = s.write({ mode: 'off' }, { tts_api: { mode: 'ssh', url: `http://127.0.0.1:${port}`, ssh_host: 'api-box' } });
  const using = (voiceProvider: Config['voiceProvider']): Config => ({ ...c, voiceProvider });
  const api = supervisor({ id: 'tts_api', config: using('gsv_remote'), watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    api.start();
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([api.state.kind, s.launches()], ['stopped', []]);
    await api.restartIfChanged(using('gsv_api'));
    assert.ok(await until(10, () => api.state.kind === 'running' && s.launches().length === 1), s.seen.join('\n'));
    await api.restartIfChanged(using('openai_speech'));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([api.state.kind, api.view.state, s.launches().length], ['stopped', null, 1]);
  } finally {
    await api.stop();
    await s.cleanup();
  }
});

test('with its plug-in off, begin runs no remote ensure and again no remote stop; both answer plugin_off', async () => {
  const s = setup();
  const port = await freePort();
  const c = s.write({ mode: 'off' }, { motion: { mode: 'ssh', url: `http://127.0.0.1:${port}`, ssh_host: 'motion-box', start_script: '/srv/motion.sh' } });
  const config = { ...c, plugins: Object.fromEntries(Object.keys(c.plugins).map((k) => [k, false])) as Config['plugins'] };
  const asked: string[] = [];
  const tunnel = supervisor({ id: 'motion', config, watcherScript: s.watcher,
    remote: async (host, script, action) => { asked.push(`${host} ${script} ${action}`); return { ok: true, line: 'ready' }; } });
  try {
    tunnel.start();
    assert.deepEqual(await tunnel.begin(), { ok: false, error: 'plugin_off', line: null });
    assert.deepEqual(await tunnel.again(), { ok: false, error: 'plugin_off', line: null });
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([asked, s.launches(), tunnel.state.kind], [[], [], 'stopped']);
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('with its plug-in off, a url service\'s address is not checked at start or on a restart', async () => {
  const { server, port } = await hold();
  let checks = 0;
  server.on('connection', (socket) => { checks += 1; socket.destroy(); });
  const s = setup();
  const off = () => {
    const c = s.write({ mode: 'off' }, { motion: { mode: 'url', url: `http://127.0.0.1:${port}` } });
    return { ...c, plugins: Object.fromEntries(Object.keys(c.plugins).map((k) => [k, false])) as Config['plugins'] };
  };
  const service = supervisor({ id: 'motion', config: off(), watcherScript: s.watcher, timeScale: 0.002 });
  const period = SERVICE_TIMING.urlRecheck * 1000 * 0.002;
  try {
    service.start();
    await new Promise((r) => setTimeout(r, period * 4));
    await service.restart(off());
    await new Promise((r) => setTimeout(r, period * 4));
    assert.deepEqual([checks, service.view.reachable], [0, null]);
  } finally {
    server.close();
    await service.stop();
    await s.cleanup();
  }
});

test('the tts_breeze record is checked only while voice_provider is breeze_api', async () => {
  const { server, port } = await hold();
  let checks = 0;
  server.on('connection', (socket) => { checks += 1; socket.destroy(); });
  const s = setup();
  const c = s.write({ mode: 'off' }, { tts_breeze: { mode: 'url', url: `http://127.0.0.1:${port}` } });
  const using = (voiceProvider: Config['voiceProvider']): Config => ({ ...c, voiceProvider });
  const timeScale = 0.002;
  const breeze = supervisor({ id: 'tts_breeze', config: using('breeze_cpp'), watcherScript: s.watcher, timeScale });
  const period = SERVICE_TIMING.urlRecheck * 1000 * timeScale;
  try {
    breeze.start();
    await new Promise((r) => setTimeout(r, period * 4));
    assert.deepEqual([checks, breeze.view.reachable], [0, null]);
    await breeze.restartIfChanged(using('breeze_api'));
    assert.ok(await until(10, () => checks > 0 && breeze.view.reachable === true));
  } finally {
    server.close();
    await breeze.stop();
    await s.cleanup();
  }
});

test('after stop, the shell\'s quit, neither a restart nor a start launches the service again', async () => {
  const s = setup();
  const port = await freePort();
  const config = s.write({ url: `http://127.0.0.1:${port}` });
  const tunnel = supervisor({ config, watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().length === 1), s.seen.join('\n'));
    await tunnel.stop();
    await tunnel.restart(config);
    tunnel.start();
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual([tunnel.state.kind, s.launches().length], ['stopped', 1]);
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('local runs the command under parent_watch.py in its cwd, starting until its port listens, then running', async () => {
  const s = setup({ mode: 'listen' });
  const port = await freePort();
  process.env.LISTEN_DELAY = '300';
  const cwd = join(s.dir, 'srv');
  mkdirSync(cwd);
  const config = s.write({ mode: 'local', url: `http://127.0.0.1:${port}`, ssh_host: '', command: ['tts-server', '--port', String(port)], cwd });
  const service = supervisor({ config, watcherScript: s.watcher, timeScale: 0.2, onStatus: s.onStatus });
  try {
    service.start();
    assert.ok(await until(5, () => s.launches().length === 1), s.seen.join('\n'));
    assert.equal(service.state.kind, 'starting');
    assert.ok(await until(10, () => service.state.kind === 'running'), s.seen.join('\n'));
    assert.deepEqual(s.launches()[0], ['--parent-pid', String(process.pid), '--', 'tts-server', '--port', String(port)]);
    assert.equal(realpathSync(s.cwds()[0]!), realpathSync(cwd));
    assert.deepEqual(s.seen, ['starting', 'running']);
    assert.deepEqual(service.view, { mode: 'local', state: { kind: 'running' }, pid: service.pid, detail: null, reachable: null });
    await service.stop();
    assert.deepEqual(s.seen, ['starting', 'running', 'stopped']);
  } finally {
    delete process.env.LISTEN_DELAY;
    await service.stop();
    await s.cleanup();
  }
});

test('a missing listener reports its port unless the user stops the service as the deadline expires', async () => {
  const s = setup({ mode: 'stay' });
  const port = await freePort();
  let stopOnExit = false;
  let stopped: Promise<unknown> | undefined;
  const service = supervisor({ config: s.write({ mode: 'local', url: `http://127.0.0.1:${port}`, command: ['srv'] }),
    watcherScript: s.watcher, timeScale: 0.01, listenTimeScale: 0.002, onStatus: (view) => {
      if (stopOnExit && view.state?.kind === 'stopped') {
        stopOnExit = false;
        stopped = service.end();
      }
    } });
  try {
    service.start();
    assert.ok(await until(10, () => service.state.kind === 'failed'));
    assert.ok(service.state.kind === 'failed' && service.state.reason.includes(String(port)));
    // The exit notification is the last chance for a user stop to supersede the deadline failure.
    stopOnExit = true;
    await service.begin();
    assert.ok(await until(10, () => stopped !== undefined));
    await stopped;
    assert.equal(service.view.state?.kind, 'stopped');
  } finally {
    await service.stop();
    await s.cleanup();
  }
});

test('a local command that exits restarts with the backoff; a taken port or a missing cwd starts nothing', async () => {
  const s = setup({ mode: 'crash' });
  const port = await freePort();
  // Scaled so the 300 s crash window holds the five crashes.
  const service = supervisor({ config: s.write({ mode: 'local', url: `http://127.0.0.1:${port}`, command: ['srv'] }),
    watcherScript: s.watcher, timeScale: 0.01, onStatus: s.onStatus });
  try {
    service.start();
    assert.ok(await until(20, () => service.state.kind === 'failed'), s.seen.join('\n'));
    assert.deepEqual(s.seen.filter((x) => x.startsWith('backoff') || x.startsWith('failed')),
      ['backoff(1)', 'backoff(2)', 'backoff(4)', 'backoff(8)', 'failed(300 秒内崩溃 5 次)']);
    assert.equal(s.launches().length, 5);
  } finally {
    await service.stop();
    await s.cleanup();
  }
  const { server, port: taken } = await hold();
  try {
    for (const [tts, reason] of [[{ url: `http://127.0.0.1:${taken}` }, `端口 ${taken} 被占用`],
      [{ url: `http://127.0.0.1:${port}`, cwd: '/no/such/dir' }, '工作目录不存在 /no/such/dir']] as const) {
      const t = setup({ mode: 'listen' });
      const local = supervisor({ config: t.write({ mode: 'local', command: ['srv'], ...tts }), watcherScript: t.watcher, onStatus: t.onStatus });
      try {
        local.start();
        assert.ok(await until(5, () => t.seen.length === 1), t.seen.join('\n'));
        assert.deepEqual([t.seen, t.launches()], [[`failed(${reason})`], []]);
      } finally {
        await local.stop();
        await t.cleanup();
      }
    }
  } finally {
    server.close();
  }
});
