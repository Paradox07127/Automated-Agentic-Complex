// ServiceSupervisor: a service's command lines under `ssh` and `local`, its port checks, backoff, restart and stop, and the
// remote start script. The wrapper is a Node script run with process.execPath as `python`; no ssh starts and no host is reached.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Config, servicePort } from '../src/common/config.ts';
import { initialRuntime, reduced, runtimeJson, runtimePhase, type ServiceView, type SlotState } from '../src/common/runtime.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { coalescedRestart } from '../src/main/ops/supervisor.ts';
import { until } from './wait.ts';
import { lsofListeners, ownSshListeners, tasklistImage } from '../src/main/platform/index.ts';
import { remoteArguments, SERVICE_TIMING, type ServiceOptions, ServiceSupervisor, tunnelArguments, watcherArguments } from '../src/main/services/supervisor.ts';

/** Appends its arguments and working directory as one JSON line to ARGS, then stays until SIGTERM; exits 255 at once with
 *  `crash`; exits 600 ms after SIGTERM with `slow`; with `listen` and a `--port P` among its arguments, listens on 127.0.0.1:P after LISTEN_DELAY ms; like a
 *  connected ssh, listens on the port of an `-L` among its arguments after LISTEN_DELAY ms unless `handshake`. */
const WATCHER = String.raw`
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.TUNNEL_ARGS, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
console.log('watcher up');
console.error('watcher err');
if (process.env.TUNNEL_MODE === 'crash') process.exit(255);
if (process.env.TUNNEL_MODE === 'slow') process.on('SIGTERM', () => setTimeout(() => process.exit(0), 600));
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

test('tunnelArguments forwards each port once from the host to the same port here', () => {
  assert.deepEqual(tunnelArguments('gpu-box', [9880, 9881, 9880], 'mac'), ['/usr/bin/ssh', '-N', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o',
    'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'GatewayPorts=no', '-L', '127.0.0.1:9880:127.0.0.1:9880',
    '-L', '127.0.0.1:9881:127.0.0.1:9881', '--', 'gpu-box']);
});

test('on Windows the tunnel runs the system\'s OpenSSH ssh.exe with the same options; python gets agentd\'s flags', () => {
  const options = tunnelArguments('gpu-box', [9880], 'mac').slice(1);
  assert.deepEqual(tunnelArguments('gpu-box', [9880], 'windows', { SystemRoot: 'D:\\Win' }), ['D:\\Win\\System32\\OpenSSH\\ssh.exe', ...options]);
  assert.deepEqual(tunnelArguments('gpu-box', [9880], 'windows', {}), ['C:\\Windows\\System32\\OpenSSH\\ssh.exe', ...options]);
  const watch = ['--parent-pid', String(process.pid), '--'];
  const ssh = tunnelArguments('gpu-box', [9880], 'windows', {});
  assert.deepEqual(watcherArguments('w.py', ssh, ['-I', '-B']), ['-I', '-B', 'w.py', ...watch, ...ssh]);
  assert.deepEqual(watcherArguments('w.py', ['srv', '--port', '1']), ['w.py', ...watch, 'srv', '--port', '1']);
});

test('the remote start script runs over ssh in batch mode with a connect timeout, the action last', () => {
  assert.deepEqual(remoteArguments('gpu-box', '/opt/tts/ensure.sh', 'ensure', 'mac'),
    ['/usr/bin/ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', 'gpu-box', '/opt/tts/ensure.sh', 'ensure']);
  assert.equal(remoteArguments('gpu-box', '/s', 'stop', 'windows', {})[0], 'C:\\Windows\\System32\\OpenSSH\\ssh.exe');
});

test('tasklistImage reads the image name from the first CSV field in any display language; the no-match notice is none', () => {
  assert.equal(tasklistImage('"ssh.exe","4312","Console","1","8,124 K"\r\n'), 'ssh.exe');
  assert.equal(tasklistImage('\r\n"ssh.exe","4312","Konsole","1","8.124 K"\r\n'), 'ssh.exe');
  assert.equal(tasklistImage('INFO: No tasks are running which match the specified criteria.\r\n'), undefined);
  assert.equal(tasklistImage('信息: 没有运行的任务匹配指定标准。\r\n'), undefined);
});

test('on Windows a taken port is ours when every listener is ssh.exe, with no uid test; macOS still tests the uid', () => {
  const l = (command: string, uid?: number) => ({ pid: 1, uid, command });
  assert.equal(ownSshListeners([l('ssh.exe')], 'windows', undefined), true);
  assert.equal(ownSshListeners([l('SSH.EXE'), l('ssh.exe', 7)], 'windows', undefined), true);
  for (const listed of [[l('ssh.exe'), l('node.exe')], [l('')], [l('ssh')], []]) assert.equal(ownSshListeners(listed, 'windows', undefined), false);
  assert.equal(ownSshListeners([l('ssh', 501)], 'mac', 501), true);
  for (const listed of [[l('ssh.exe', 501)], [l('ssh', 0)], [l('ssh')]]) assert.equal(ownSshListeners(listed, 'mac', 501), false);
});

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
    assert.equal(tunnel.view.detail, `无法启动程序：${process.execPath}\u0000`);
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('servicePort is the port written in the url; none written or no URL is null', () => {
  assert.equal(servicePort('http://127.0.0.1:9880'), 9880);
  assert.equal(servicePort('ws://gpu:9001/tts'), 9001);
  assert.equal(servicePort('http://127.0.0.1/tts'), null);
  assert.equal(servicePort(''), null);
  assert.equal(servicePort('not a url'), null);
});

test('lsofListeners reads pid, uid and command from lsof -Fpcu', () => {
  assert.deepEqual(lsofListeners('p100\ncssh\nu501\nf3\np200\ncPython\nu0\nf7\n'),
    [{ pid: 100, uid: 501, command: 'ssh' }, { pid: 200, uid: 0, command: 'Python' }]);
  assert.deepEqual(lsofListeners(''), []);
});

test('under url and off start launches nothing, the view has no state, and start answers not_supervised', async () => {
  for (const mode of ['url', 'off']) {
    const s = setup({ tts: { mode } });
    const service = supervisor({ config: s.config, watcherScript: s.watcher, onStatus: s.onStatus });
    try {
      service.start();
      await new Promise((r) => setTimeout(r, 100));
      const { reachable, ...view } = service.view;
      assert.deepEqual([view, s.seen, s.launches()], [{ mode, state: null, pid: null, detail: null }, [], []]);
      assert.equal(mode === 'url' ? typeof reachable : reachable, mode === 'url' ? 'boolean' : null);
      assert.deepEqual(await service.begin(), { ok: false, error: 'not_supervised', line: null });
      assert.deepEqual(await service.again(), { ok: false, error: 'not_supervised', line: null });
    } finally {
      await service.stop();
      await s.cleanup();
    }
  }
});

test('under url the address is checked at start and every period: true while it listens, false once it does not', async () => {
  const { server, port } = await hold();
  const s = setup({ tts: { mode: 'url', url: `http://127.0.0.1:${port}` } });
  const seen: (boolean | null)[] = [];
  // A period of 60 s scaled to 120 ms.
  const service = supervisor({ config: s.config, watcherScript: s.watcher, timeScale: 0.002, onStatus: (v) => seen.push(v.reachable) });
  try {
    assert.equal(service.view.reachable, null, 'null before the first check');
    service.start();
    assert.ok(await until(5, () => service.view.reachable === true), JSON.stringify(seen));
    await new Promise<void>((r) => server.close(() => r()));
    assert.ok(await until(5, () => service.view.reachable === false), JSON.stringify(seen));
    assert.deepEqual(seen, [true, false], 'a check that changes nothing says nothing');
  } finally {
    server.close();
    await service.stop();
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

test('without runtime.python the service fails naming it', async () => {
  const s = setup();
  const config: Config = { ...s.config, missingComponents: { 'runtime.python': 'componentMissing' } };
  const tunnel = supervisor({ config, watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(5, () => s.seen.length === 1), s.seen.join('\n'));
    assert.deepEqual([s.seen, s.launches()], [['failed(缺少 runtime.python 组件)'], []]);
  } finally {
    await tunnel.stop();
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

test('an ssh tunnel is starting while ssh connects and running once its forwarded port listens', async () => {
  const s = setup({ mode: 'handshake' });
  const port = await freePort();
  const tunnel = supervisor({ config: s.write({ url: `http://127.0.0.1:${port}` }), watcherScript: s.watcher, timeScale: 0.2, onStatus: s.onStatus });
  const forwarded = createServer();
  try {
    tunnel.start();
    assert.ok(await until(5, () => s.launches().length === 1), s.seen.join('\n'));
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(s.seen, ['starting']);
    await new Promise<void>((r) => forwarded.listen(port, '127.0.0.1', r));
    assert.ok(await until(5, () => tunnel.state.kind === 'running'), s.seen.join('\n'));
    assert.deepEqual(s.seen, ['starting', 'running']);
  } finally {
    forwarded.close();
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

test('two restarts at once leave one start: an external port is checked again once per period, not twice', async () => {
  const { server, port } = await hold();
  const s = setup({ tts: { url: `http://127.0.0.1:${port}` } });
  const uid = process.getuid?.();
  let checks = 0;
  const tunnel = supervisor({ config: s.config, watcherScript: s.watcher, timeScale: 0.005,
    listeners: async () => { checks += 1; return [{ pid: 1, uid, command: 'ssh' }]; }, onStatus: s.onStatus });
  try {
    await Promise.all([tunnel.restart(s.config), tunnel.restart(s.config)]);
    assert.ok(await until(5, () => tunnel.state.kind === 'external'), s.seen.join('\n'));
    const before = checks;
    // One period is 300 ms.
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(checks - before, 1);
  } finally {
    server.close();
    await tunnel.stop();
    await s.cleanup();
  }
});

test('a port held by this user\'s ssh is external, checked again after 60 s, then the tunnel starts', async () => {
  const { server, port } = await hold();
  const s = setup({ tts: { url: `http://127.0.0.1:${port}` } });
  const uid = process.getuid?.();
  let checks = 0;
  const tunnel = supervisor({ config: s.config, watcherScript: s.watcher, timeScale: 0.01,
    listeners: async () => { checks += 1; return [{ pid: 1, uid, command: 'ssh' }]; }, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(5, () => checks >= 2), `checks ${checks}`);
    assert.deepEqual([s.seen, s.launches()], [['external'], []]);
    await new Promise<void>((r) => server.close(() => r()));
    assert.ok(await until(5, () => tunnel.state.kind === 'running'), s.seen.join('\n'));
    assert.deepEqual(s.seen, ['external', 'starting', 'running']);
  } finally {
    server.close();
    await tunnel.stop();
    await s.cleanup();
  }
});

test('a python that cannot be spawned fails the service with the menu\'s text', async () => {
  const s = setup();
  const port = await freePort();
  const missing = join(s.dir, 'no-such-python');
  const config: Config = { ...s.write({ url: `http://127.0.0.1:${port}` }), python: missing };
  const tunnel = supervisor({ config, watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(5, () => tunnel.state.kind === 'failed'), s.seen.join('\n'));
    assert.deepEqual(s.seen, ['starting', `failed(未找到可执行程序：${missing})`]);
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('restart takes config.json read again: off stops the tunnel, a new host starts it there', async () => {
  const s = setup();
  const port = await freePort();
  const tunnel = supervisor({ config: s.write({ url: `http://127.0.0.1:${port}` }), watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    tunnel.start();
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().length === 1), s.seen.join('\n'));
    await tunnel.restart(s.write({ url: `http://127.0.0.1:${port}`, mode: 'off' }));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([tunnel.state, tunnel.view.state, tunnel.record.mode, s.launches().length], [{ kind: 'stopped' }, null, 'off', 1]);
    await tunnel.restart(s.write({ url: `http://127.0.0.1:${port}`, ssh_host: 'other-box' }));
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().length === 2), s.seen.join('\n'));
    assert.equal(s.launches()[1]!.at(-1), 'other-box');
    assert.deepEqual(s.seen, ['starting', 'running', 'stopped', 'starting', 'running']);
  } finally {
    await tunnel.stop();
    await s.cleanup();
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

test('a settings save restarts a service only when its record or its plug-in\'s switch changed; another plug-in\'s switch leaves it running', async () => {
  const s = setup();
  const port = await freePort();
  const motion = { mode: 'ssh', url: `http://127.0.0.1:${port}`, ssh_host: 'motion-box' };
  const saved = (record: Record_, on: Record<string, boolean>): Config => {
    const c = s.write({ mode: 'off' }, { motion: record });
    return { ...c, plugins: { ...c.plugins, ...on } };
  };
  const tunnel = supervisor({ id: 'motion', config: saved(motion, { motion_generation: true, card_game: false }), watcherScript: s.watcher, onStatus: s.onStatus });
  const motionLaunches = () => s.launches().filter((a) => a.includes('motion-box') || a.includes('other-box')).length;
  try {
    tunnel.start();
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && motionLaunches() === 1), s.seen.join('\n'));
    await tunnel.restartIfChanged(saved(motion, { motion_generation: true, card_game: true }));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([tunnel.state.kind, motionLaunches(), s.seen], ['running', 1, ['starting', 'running']]);
    await tunnel.restartIfChanged(saved(motion, { motion_generation: false, card_game: true }));
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([tunnel.state.kind, motionLaunches()], ['stopped', 1]);
    await tunnel.restartIfChanged(saved(motion, { motion_generation: true, card_game: true }));
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && motionLaunches() === 2), s.seen.join('\n'));
    await tunnel.restartIfChanged(saved({ ...motion, ssh_host: 'other-box' }, { motion_generation: true, card_game: true }));
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && motionLaunches() === 3), s.seen.join('\n'));
    assert.equal(s.launches().at(-1)!.at(-1), 'other-box');
    // The explicit restart starts it again unchanged.
    await tunnel.restart(saved({ ...motion, ssh_host: 'other-box' }, { motion_generation: true, card_game: true }));
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && motionLaunches() === 4), s.seen.join('\n'));
  } finally {
    await tunnel.stop();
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

test('coalescedRestart: a settings save\'s restartSoon runs as not full, a restart as full, and a restart drops a pending restartSoon', async () => {
  const runs: boolean[] = [];
  const r = coalescedRestart((full) => { runs.push(full); }, 20);
  r.restartSoon();
  r.restartSoon();
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(runs, [false]);
  r.restartSoon();
  r.restart();
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(runs, [false, true]);
  r.restartSoon();
  r.restart(false);
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(runs, [false, true, false]);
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

test('of the voice records only the one voice_provider speaks through runs; another is not started, checked or begun', async () => {
  const { server, port: urlPort } = await hold();
  let checks = 0;
  server.on('connection', (socket) => { checks += 1; socket.destroy(); });
  const s = setup();
  const apiPort = await freePort();
  const c = s.write({ mode: 'off' }, { tts_api: { mode: 'ssh', url: `http://127.0.0.1:${apiPort}`, ssh_host: 'api-box' },
    tts_openai: { mode: 'url', url: `http://127.0.0.1:${urlPort}` } });
  const using = (voiceProvider: Config['voiceProvider']): Config => ({ ...c, voiceProvider });
  const api = supervisor({ id: 'tts_api', config: using('gsv_remote'), watcherScript: s.watcher, timeScale: 0.01 });
  const openai = supervisor({ id: 'tts_openai', config: using('gsv_api'), watcherScript: s.watcher, timeScale: 0.01 });
  const period = SERVICE_TIMING.urlRecheck * 1000 * 0.01;
  try {
    api.start();
    openai.start();
    await new Promise((r) => setTimeout(r, period * 4));
    assert.deepEqual([api.supervised, api.view.state, s.launches(), checks, openai.view.reachable], [false, null, [], 0, null]);
    assert.deepEqual(await api.begin(), { ok: false, error: 'not_supervised', line: null });
    await api.restart(using('gsv_api'));
    assert.ok(await until(10, () => api.state.kind === 'running' && s.launches().some((a) => a.at(-1) === 'api-box')), s.seen.join('\n'));
    await openai.restart(using('openai_speech'));
    assert.ok(await until(10, () => openai.view.reachable === true));
    await api.restart(using('openai_speech'));
    assert.deepEqual([api.state.kind, api.view.state, s.launches().length], ['stopped', null, 1]);
  } finally {
    server.close();
    await api.stop();
    await openai.stop();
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
  const breeze = supervisor({ id: 'tts_breeze', config: using('breeze_cpp'), watcherScript: s.watcher, timeScale: 0.01 });
  const period = SERVICE_TIMING.urlRecheck * 1000 * 0.01;
  try {
    breeze.start();
    await new Promise((r) => setTimeout(r, period * 4));
    assert.deepEqual([checks, breeze.view.reachable], [0, null]);
    await breeze.restart(using('breeze_api'));
    assert.ok(await until(10, () => breeze.view.reachable === true));
  } finally {
    server.close();
    await breeze.stop();
    await s.cleanup();
  }
});

test('a restart into off or url says so at once: the view has the new mode and not the old failure', async () => {
  const { server, port } = await hold();
  const s = setup({ tts: { url: `http://127.0.0.1:${port}` } });
  const views: ServiceView[] = [];
  const tunnel = supervisor({ config: s.config, watcherScript: s.watcher, listeners: async () => [{ pid: 1, uid: -1, command: 'node' }],
    onStatus: (v) => views.push(v) });
  try {
    tunnel.start();
    assert.ok(await until(5, () => tunnel.state.kind === 'failed'), JSON.stringify(views));
    for (const mode of ['off', 'url'] as const) {
      await tunnel.restart(s.write({ url: `http://127.0.0.1:${port}`, mode }));
      assert.deepEqual(views.at(-1), { mode, state: null, pid: null, detail: null, reachable: null }, mode);
    }
  } finally {
    server.close();
    await tunnel.stop();
    await s.cleanup();
  }
});

test('of two restarts in a row only the later one starts: ssh then off launches nothing', async () => {
  const s = setup();
  const port = await freePort();
  const ssh = s.write({ url: `http://127.0.0.1:${port}` }), off = s.write({ url: `http://127.0.0.1:${port}`, mode: 'off' });
  const tunnel = supervisor({ config: off, watcherScript: s.watcher, onStatus: s.onStatus });
  try {
    await Promise.all([tunnel.restart(ssh), tunnel.restart(off)]);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([tunnel.state.kind, tunnel.record.mode, s.launches()], ['stopped', 'off', []]);
  } finally {
    await tunnel.stop();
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

test('with a start script, begin starts the tunnel and answers ensure\'s line, end stops it and runs the remote stop', async () => {
  const s = setup();
  const port = await freePort();
  const config = s.write({ url: `http://127.0.0.1:${port}`, start_script: '/opt/tts/ensure.sh' });
  const asked: string[] = [];
  const replies: Record<string, { ok: boolean; line: string }> = { ensure: { ok: true, line: 'ready 12' }, stop: { ok: true, line: 'stopped' } };
  const tunnel = supervisor({ config, watcherScript: s.watcher, onStatus: s.onStatus,
    remote: async (host, script, action) => { asked.push(`${host} ${script} ${action}`); return replies[action]!; } });
  try {
    assert.deepEqual(await tunnel.begin(), { ok: true, line: 'ready 12' });
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().length === 1), s.seen.join('\n'));
    assert.deepEqual(await tunnel.end(), { ok: true, line: 'stopped' });
    assert.equal(tunnel.state.kind, 'stopped');
    replies.ensure = { ok: false, line: 'fail no gpu' };
    assert.deepEqual(await tunnel.again(), { ok: false, error: 'ensure_failed', line: 'fail no gpu' });
    assert.equal(tunnel.view.detail, 'fail no gpu');
    assert.deepEqual(asked, ['gpu-box /opt/tts/ensure.sh ensure', 'gpu-box /opt/tts/ensure.sh stop', 'gpu-box /opt/tts/ensure.sh stop',
      'gpu-box /opt/tts/ensure.sh ensure']);
    assert.ok(await until(10, () => tunnel.state.kind === 'running' && s.launches().length === 2), s.seen.join('\n'));
  } finally {
    await tunnel.stop();
    await s.cleanup();
  }
});

test('without a start script begin and end only start and stop the tunnel', async () => {
  const s = setup();
  const port = await freePort();
  const tunnel = supervisor({ config: s.write({ url: `http://127.0.0.1:${port}` }), watcherScript: s.watcher, onStatus: s.onStatus,
    remote: async () => assert.fail('no remote call') });
  try {
    assert.deepEqual(await tunnel.begin(), { ok: true, line: null });
    assert.ok(await until(10, () => tunnel.state.kind === 'running'), s.seen.join('\n'));
    assert.deepEqual(await tunnel.end(), { ok: true, line: null });
    assert.equal(tunnel.state.kind, 'stopped');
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

test('a local command whose port does not listen within 90 s is stopped and fails naming the port and the time', async () => {
  const s = setup({ mode: 'stay' });
  const port = await freePort();
  // 90 s scaled to 900 ms.
  const service = supervisor({ config: s.write({ mode: 'local', url: `http://127.0.0.1:${port}`, command: ['srv'] }),
    watcherScript: s.watcher, timeScale: 0.01, listenTimeScale: 0.01, onStatus: s.onStatus });
  try {
    service.start();
    assert.ok(await until(10, () => service.state.kind === 'failed'), s.seen.join('\n'));
    assert.deepEqual(s.seen, ['starting', 'stopped', `failed(在 90 秒内端口 ${port} 未进入监听状态)`]);
  } finally {
    await service.stop();
    await s.cleanup();
  }
});

test('an end or restart while the 90 s deadline stops the command is not undone by that stop\'s failure',
  { skip: process.platform === 'win32' ? 'kill(SIGTERM) ends the process at once on Windows; no handler runs' : false }, async () => {
  const s = setup({ mode: 'slow' });
  const port = await freePort();
  // The deadline at 900 ms; the command exits 600 ms after its SIGTERM.
  const config = s.write({ mode: 'local', url: `http://127.0.0.1:${port}`, command: ['srv'] });
  const service = supervisor({ config, watcherScript: s.watcher, timeScale: 0.25, listenTimeScale: 0.01, onStatus: s.onStatus });
  const kind = () => service.state.kind;
  try {
    service.start();
    assert.ok(await until(5, () => s.launches().length === 1), s.seen.join('\n'));
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(kind(), 'starting', 'the deadline stop waits for the exit');
    await service.end();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(kind(), 'stopped', s.seen.join('\n'));
    await service.restart(config);
    assert.ok(await until(5, () => s.launches().length === 2), s.seen.join('\n'));
    await new Promise((r) => setTimeout(r, 1200));
    await service.restart(config);
    assert.ok(await until(5, () => s.launches().length === 3), s.seen.join('\n'));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(kind(), 'starting', s.seen.join('\n'));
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

test('the runtime carries a service\'s external state as `external`, which is not degraded; a failed one is', () => {
  const view = (state: SlotState) => ({ mode: 'ssh' as const, state, pid: null, detail: state.kind === 'failed' ? state.reason : null, reachable: null });
  const s = reduced(initialRuntime(0), { kind: 'service', id: 'tts', view: view({ kind: 'external' }) }, 5);
  assert.equal(s.revision, 1);
  assert.deepEqual(runtimeJson(s).services.tts, { mode: 'ssh', state: { kind: 'external' }, pid: null, detail: null, reachable: null });
  assert.equal(reduced(s, { kind: 'service', id: 'tts', view: view({ kind: 'external' }) }, 9), s);
  const failed = reduced(s, { kind: 'service', id: 'tts', view: view({ kind: 'failed', reason: '端口 9880 被占用' }) }, 9);
  assert.deepEqual(runtimeJson(failed).services.tts, { mode: 'ssh', state: { kind: 'failed', reason: '端口 9880 被占用' }, pid: null,
    detail: '端口 9880 被占用', reachable: null });
  assert.deepEqual(failed.degraded, [{ source: 'service', code: 'service_failed', detail: 'tts' }]);
  assert.notEqual(runtimePhase(s), 'degraded');
  const backoff = reduced(failed, { kind: 'service', id: 'tts', view: view({ kind: 'backoff', seconds: 4 }) }, 9);
  assert.deepEqual([runtimeJson(backoff).services.tts.state, backoff.degraded], [{ kind: 'backoff', seconds: 4 }, []]);
});
