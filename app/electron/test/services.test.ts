// ServiceSupervisor: the ssh tunnel, local command or address of one service of config.json. parent_watch.py is a Node script
// run with process.execPath as `python`; no ssh starts and no host is reached.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Config } from '../src/common/config.ts';
import { loadConfig } from '../src/main/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { SERVICE_TIMING, type ServiceOptions, ServiceSupervisor } from '../src/main/services/supervisor.ts';
import type { ServiceId } from '../../../protocol/ui-bridge/shell.mts';
import { sleep, until } from './wait.ts';

/** Records its command and working directory in ARGS, then by MODE: `up` listens on the port of `--port` or ssh's `-L` after
 *  300 ms, `silent` never does, `crash` and `exit127` exit, `missing` says its command cannot start, as parent_watch.py. */
const WATCHER = String.raw`
const args = process.argv.slice(process.argv.indexOf('--') + 1), mode = process.env.SERVICE_MODE;
require('node:fs').appendFileSync(process.env.SERVICE_ARGS, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
if (mode === 'crash') process.exit(255);
if (mode === 'exit127') process.exit(127);
if (mode === 'missing') {
  process.stderr.write('parent_watch: cannot run: ' + args[0] + '\n');
  process.exitCode = 127;
  return;
}
const port = args.includes('--port') ? args[args.indexOf('--port') + 1] : args[args.indexOf('-L') + 1].split(':')[1];
if (mode === 'up') setTimeout(() => require('node:net').createServer().listen(Number(port), '127.0.0.1'), 300);
setInterval(() => {}, 1000);
`;

/** A port something of ours listens on; `asked` counts the connections it took. */
async function heldPort(t: TestContext) {
  const held = { port: 0, asked: 0 };
  const server = createServer((socket) => {
    held.asked += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  held.port = (server.address() as { port: number }).port;
  return held;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Service `id` over a config whose `services.<id>` is `record`, on a free port of its own unless `record` names a url; stopped when the test ends. */
async function service(t: TestContext, record: Record<string, unknown>, o: Partial<ServiceOptions> & { mode?: string; on?: (c: Config) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'services-')), watcherScript = join(dir, 'parent_watch.cjs'), args = join(dir, 'args.jsonl');
  const { mode, on, ...options } = o, id: ServiceId = o.id ?? 'tts', path = join(dir, 'config.json'), url = `http://127.0.0.1:${await freePort()}`;
  writeFileSync(watcherScript, WATCHER);
  Object.assign(process.env, { SERVICE_ARGS: args, SERVICE_MODE: mode ?? 'up' });
  /** The config with `record` changed by `over`, then by `change`. */
  const config = (over: object = {}, change = on): Config => {
    writeFileSync(path, JSON.stringify({ characters: [], agentd_dir: dir, python: process.execPath, agentd_port: 48810, support_dir: dir,
      agentd_state_dir: join(dir, 'state'), voice_provider: 'gsv_remote', services: { [id]: { url, ssh_host: 'gpu-box', ...record, ...over } } }));
    const c = loadConfig(path);
    change?.(c);
    return c;
  };
  const states: string[] = [];
  // The fake python is node, which takes no `-I -B`: the spawns run as on macOS on every host.
  const run = new ServiceSupervisor({ id, platform: 'mac', watcherScript, config: config(), ...options, onStatus: (view) => {
    const { state } = view;
    const text = state === null ? 'none' : state.kind === 'failed' ? state.reason : state.kind === 'backoff' ? `backoff ${state.seconds}` : state.kind;
    if (text !== states.at(-1)) states.push(text);
    options.onStatus?.(view);
  } });
  t.after(async () => {
    await run.stop();
    // A log write still in flight creates its file under logs/ while rmSync runs (ENOTEMPTY).
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  });
  // Whole lines only: the watcher may be in the middle of appending one.
  const launches = () => (existsSync(args) ? readFileSync(args, 'utf8').split('\n').slice(0, -1) : []).map((l) => JSON.parse(l) as { args: string[]; cwd: string });
  return { run, dir, config, states, launches, reaches: async (state: string) => assert.ok(await until(20, () => states.includes(state)), `${state}: ${states}`) };
}

const LOCAL = { mode: 'local', command: ['/opt/tts/serve', '--port'] };

test('her text goes to a port already taken only when this user\'s own ssh holds it', async (t) => {
  const { port } = await heldPort(t), uid = process.getuid?.();
  for (const [platform, listed, state] of [['mac', [{ uid, command: 'ssh' }], 'external'], ['mac', [{ uid, command: 'node' }], `端口 ${port} 被占用`],
    ['mac', [{ uid: -1, command: 'ssh' }], `端口 ${port} 被占用`], ['mac', [], `端口 ${port} 被占用`],
    ['windows', [{ uid: undefined, command: 'ssh.exe' }], 'external'], ['windows', [{ uid: undefined, command: 'node.exe' }], `端口 ${port} 被占用`]] as const) {
    const s = await service(t, { mode: 'ssh', url: `http://127.0.0.1:${port}` }, { platform, listeners: async () => listed.map((l) => ({ pid: 1, ...l })) });
    s.run.start();
    await s.reaches(state);
    assert.deepEqual(s.launches(), []);
  }
});

test('a tunnel runs once it forwards; after the quit\'s stop nothing starts it again', async (t) => {
  const s = await service(t, { mode: 'ssh' });
  s.run.start();
  await s.reaches('running');
  assert.deepEqual(s.states, ['starting', 'running']);
  assert.equal(s.launches()[0]!.args.at(-1), 'gpu-box');
  const pid = s.run.pid!;
  await s.run.stop();
  assert.throws(() => process.kill(pid, 0));
  await s.run.restart(s.config());
  s.run.start();
  await sleep(300);
  assert.deepEqual([s.run.state.kind, s.launches().length], ['stopped', 1]);
});

test('a local command runs in its folder, not when the folder is gone or the port taken', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cwd-')), port = await freePort(), held = await heldPort(t);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const local = { mode: 'local', command: ['serve', '--port', String(port)], url: `http://127.0.0.1:${port}`, cwd };
  const s = await service(t, local);
  s.run.start();
  await s.reaches('running');
  assert.equal(realpathSync(s.launches()[0]!.cwd), realpathSync(cwd));
  await s.run.stop();
  for (const [over, state] of [[{ cwd: '/no/such/dir' }, '工作目录不存在 /no/such/dir'], [{ url: `http://127.0.0.1:${held.port}` }, `端口 ${held.port} 被占用`]] as const) {
    const refused = await service(t, { ...local, ...over });
    refused.run.start();
    await refused.reaches(state);
    assert.deepEqual(refused.launches(), []);
  }
});

test('a crashing service restarts after 1, 2, 4 and 8 s, says so at the 5th crash and is tried again later', async (t) => {
  // Scaled so the 300 s crash window holds the five crashes.
  const s = await service(t, { mode: 'ssh' }, { mode: 'crash', timeScale: 0.01 });
  s.run.start();
  await s.reaches('300 秒内崩溃 5 次');
  assert.deepEqual(s.states.filter((x) => x.startsWith('backoff')), ['backoff 1', 'backoff 2', 'backoff 4', 'backoff 8']);
  assert.ok(await until(10, () => s.launches().length === 6));
});

test('a program that is not there fails at once with its path; one that ends with 127 itself is a crash', async (t) => {
  const s = await service(t, LOCAL, { mode: 'missing', timeScale: 0.01 });
  s.run.start();
  await s.reaches('未找到可执行程序：/opt/tts/serve');
  await sleep(200);
  assert.equal(s.launches().length, 1);
  const own = await service(t, LOCAL, { mode: 'exit127', timeScale: 0.01 });
  own.run.start();
  await own.reaches('backoff 1');
});

test('a service that never listens is stopped and named by its port, unless the user stops it at that moment', async (t) => {
  let onStopped = () => {}, ended: Promise<unknown> | undefined;
  const s = await service(t, { mode: 'ssh' }, { mode: 'silent', timeScale: 0.01, listenTimeScale: 0.002,
    onStatus: ({ state }) => { if (state?.kind === 'stopped') onStopped(); } });
  s.run.start();
  assert.ok(await until(10, () => s.run.state.kind === 'failed'));
  assert.ok(s.states.at(-1)!.includes(new URL(s.run.record.url).port));
  onStopped = () => { ended ??= s.run.end(); };
  await s.run.begin();
  assert.ok(await until(10, () => ended !== undefined));
  await ended;
  assert.equal(s.run.state.kind, 'stopped');
});

for (const [id, on] of [['motion', (c: Config, yes: boolean) => { c.plugins = { ...c.plugins, motion_generation: yes }; }],
  ['tts_breeze', (c: Config, yes: boolean) => { c.voiceProvider = yes ? 'breeze_api' : 'breeze_cpp'; }]] as const) {
  test(`${id}: while its plug-in or voice is not in use nothing runs, here or on the host, and its address is not asked`, async (t) => {
    const asked: string[] = [], held = await heldPort(t), off = (c: Config) => on(c, false), url = `http://127.0.0.1:${held.port}`;
    const s = await service(t, { mode: 'ssh', start_script: '/srv/start.sh' }, { id, on: off, timeScale: 0.002,
      remote: async (_host, _script, action) => { asked.push(action); return { ok: true, line: '' }; } });
    s.run.start();
    await sleep(200);
    assert.equal((await s.run.begin()).ok, false);
    assert.equal((await s.run.again()).ok, false);
    await s.run.restart(s.config({ mode: 'url', url }));
    await sleep(SERVICE_TIMING.urlRecheck * 2 * 2);
    assert.deepEqual([asked, s.launches(), held.asked], [[], [], 0]);
    await s.run.restartIfChanged(s.config({ mode: 'url', url }, (c) => on(c, true)));
    assert.ok(await until(5, () => s.run.view.reachable === true && held.asked > 1));
    await s.run.restartIfChanged(s.config({ mode: 'url', url }));
    const before = held.asked;
    await sleep(SERVICE_TIMING.urlRecheck * 2 * 2);
    assert.deepEqual([held.asked, s.run.view.reachable], [before, null]);
  });
}

test('of two saves made while the service still stops, the last one runs', async (t) => {
  const s = await service(t, { mode: 'ssh' });
  s.run.start();
  await s.reaches('running');
  await Promise.all([s.run.restartIfChanged(s.config({ ssh_host: 'other-box' })), s.run.restartIfChanged(s.config())]);
  assert.ok(await until(10, () => s.run.state.kind === 'running' && s.launches().length === 2));
  assert.equal(s.launches()[1]!.args.at(-1), 'gpu-box');
});

test('a stop ends the host\'s start script still running, then runs its stop', async (t) => {
  const asked: string[] = [];
  const s = await service(t, { mode: 'ssh', start_script: '/opt/tts/ensure.sh' }, { remote: (_host, _script, action, signal) => {
    asked.push(action);
    return new Promise((resolve) => {
      if (action === 'stop') resolve({ ok: true, line: 'stopped' });
      signal!.addEventListener('abort', () => {
        asked.push('aborted');
        resolve({ ok: false, line: 'fail aborted' });
      });
    });
  } });
  const starting = s.run.begin();
  assert.ok(await until(5, () => asked.length === 1));
  assert.equal((await s.run.end()).ok, true);
  assert.equal((await starting).ok, false);
  assert.deepEqual([asked, s.run.view.detail], [['ensure', 'aborted', 'stop'], null]);
});
