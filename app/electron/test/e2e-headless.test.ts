// The headless e2e gate: the main process's
// supervision without a window over app/Tests/Fixtures/HeadlessE2E — agentd from this checkout through
// agentd_e2e.py and mock_host.py as the
// renderer the main process supervises over C3. Skipped unless AAC_ELECTRON_E2E=1.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import electronPath from 'electron';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { type ChildState, stateText } from '../src/common/agentd.ts';
import { handle } from '../src/common/bridge.ts';
import { type Config, launchCharacter } from '../src/common/config.ts';
import { i18n } from '../src/common/i18n.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient, health } from '../src/main/agentd/client.ts';
import { AgentdSupervisor } from '../src/main/agentd/supervisor.ts';
import { loadConfig } from '../src/main/config.ts';
import { lastCharacter } from '../src/main/placement/store.ts';
import { agentdOps } from '../src/main/ops/agentd.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { CharacterSwitch } from '../src/common/switch.ts';
import { linkSwitchPorts } from '../src/main/renderer/looks.ts';
import { HelperSupervisor } from '../src/main/helper/supervisor.ts';
import { flushLogs } from '../src/main/log.ts';
import { helperExecutable } from '../src/main/platform/index.ts';
import { HostLink, hostPipePath, hostSocketPath } from '../src/main/renderer/link.ts';
import { RendererSupervisor } from '../src/main/renderer/supervisor.ts';
import { e2ePort } from './port.ts';
import { until } from './wait.ts';

const REPO = resolve(import.meta.dirname, '../../..');
const FIXTURES = join(REPO, 'app/Tests/Fixtures/HeadlessE2E');
const SKIP = process.env.AAC_ELECTRON_E2E === '1' ? false : 'AAC_ELECTRON_E2E is not set';
const E2E_PORT = await e2ePort();
/** Why a renderer scenario does not run on Windows. */
const MOCK_RENDERER = 'mock_host.py runs as the renderer through a #!/bin/sh wrapper and connects to the Unix socket, both macOS only';
/** The Windows renderer and the complete character library, from the gate (electron-e2e-win); the scenario that uses them says why it skips. */
const EFW = process.env.AAC_EFW ? resolve(process.env.AAC_EFW) : '';
const EFW_LIBRARY = process.env.AAC_EFW_LIBRARY_FULL ? resolve(process.env.AAC_EFW_LIBRARY_FULL) : '';
const REAL_EFW = !existsSync(EFW) ? `no efw.exe at AAC_EFW (${EFW || 'unset'}); private\\renderer\\windows\\run.bat builds it`
  : !existsSync(EFW_LIBRARY) ? `no complete library at AAC_EFW_LIBRARY_FULL (${EFW_LIBRARY || 'unset'})` : false;
/** Where the shell looks for the platform helper; helper-win builds it there before this suite. */
const HELPER = helperExecutable(resolve(REPO, 'app'));
const REAL_HELPER = existsSync(HELPER) ? false : `no ac-helper.exe at ${HELPER}; app\\helpers\\windows\\build.bat builds it`;
/** agentd launches, imports and starts its stores before it answers ready. */
const START_TIMEOUT = 30;
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

const lines = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).length : 0;

/** The pieces index.ts wires, over one temp directory: config.json, the agentd supervisor, the renderer's state, the ops. */
class Stack {
  readonly port = E2E_PORT;
  readonly dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  readonly support = join(this.dir, 'support');
  readonly stateDir = join(this.dir, 'state');
  readonly configPath = join(this.dir, 'config.json');
  // Windows has no bash; the gate gives the host's Python as AGENTD_PYTHON.
  readonly python = process.platform === 'win32' ? process.env.AGENTD_PYTHON!
    : execFileSync('bash', [join(REPO, 'tools/platform/agentd-python.sh')], { encoding: 'utf8', timeout: 30_000 }).trim();
  readonly mockHost = join(this.dir, 'mock_host');
  readonly states: string[] = [];
  /** Times the supervisor found the agentd port held by another process and scheduled its next check. */
  portChecks = 0;
  config!: Config;
  supervisor!: AgentdSupervisor;
  /** The host link, the renderer's supervisor and the switch as index.ts wires them, once a scenario made them. */
  link: HostLink | undefined;
  avatar: RendererSupervisor | undefined;
  switcher: CharacterSwitch | undefined;
  readonly avatarStates: string[] = [];
  /** index.ts's agentd status hook beside the states. */
  private onAgentd: ((s: ChildState) => void) | undefined;

  /** `config` goes into config.json over the rest. */
  init(config: Record<string, unknown> = {}): void {
    mkdirSync(join(this.support, 'run'), { recursive: true });
    // Without a catalog agentd reads the agentd test library, whose ids the tests use.
    process.env.AGENTD_DEV_CATALOG = join(REPO, 'agent/agentd/tests/fixtures/characters/current.json');
    // mock_host.py is not executable in the checkout.
    writeFileSync(this.mockHost, `#!/bin/sh\nexec '${this.python}' -I '${FIXTURES}/mock_host.py' "$@"\n`);
    chmodSync(this.mockHost, 0o700);
    writeFileSync(this.configPath, JSON.stringify({
      avatar_app: join(this.dir, 'Avatar.app'), characters: [{ id: 'aster', name: '示例甲', avatar_app: join(this.dir, 'Avatar.app') }],
      avatar_executable: this.mockHost, agentd_dir: join(REPO, 'agent/agentd'),
      python: this.python, agentd_port: this.port, support_dir: this.support, agentd_state_dir: this.stateDir,
      share_screen_text: false, share_screenshots: false, voice_hotkey: '', hotkey_quick_input: '',
      onboarding_done: true, plugins: { screen_awareness: false },
      ...config,
    }));
    this.config = loadConfig(this.configPath);
    const stack = this;
    this.supervisor = new AgentdSupervisor({
      config: this.config, serverScript: join(FIXTURES, 'agentd_e2e.py'),
      character: launchCharacter(this.config, undefined), privacyConfigPath: this.configPath,
      // Read once per held-port check.
      get portRecheck() {
        stack.portChecks += 1;
        return 0.5;
      },
      onStatus: (s) => {
        this.states.push(stateText(s));
        this.onAgentd?.(s);
      },
    });
  }

  readonly log = (line: string): void => writeFileSync(join(this.dir, 'hostlink.log'), `${line}\n`, { flag: 'a' });

  start(): void {
    this.supervisor.start();
  }

  /** index.ts's switch over `link` and this agentd. */
  wireSwitch(link: HostLink, avatar: RendererSupervisor): CharacterSwitch {
    const known = (id: string) => this.config.characters.some((c) => c.id === id);
    const switcher = this.switcher = new CharacterSwitch(linkSwitchPorts({ link, supportDir: this.support, agentd: new AgentdClient(this.runtimePath),
      agentdRunning: () => this.supervisor.state.kind === 'running', restartAvatar: () => { void avatar.restart(); }, restartAgentd: () => {}, passOver: (id) => id,
      renderable: () => true, known, log: this.log }));
    link.on((e) => { if (e.kind === 'character') switcher.avatar(e.event); });
    return switcher;
  }

  /** index.ts's renderer wiring over mock_host.py: started beside agentd, and again when agentd came up or failed to and it is stopped. */
  async superviseRenderer(): Promise<void> {
    const link = this.link = new HostLink({ path: hostSocketPath(this.support, process.getuid!()), transport: 'unix', pid: process.pid, build: { git: 'e2e', version: 'e2e' },
      fps: () => ({ userFps: 60, batteryLow: true }), log: this.log });
    const avatar = this.avatar = new RendererSupervisor({ config: this.config, platform: 'mac', settings: () => ({}), state: () => ({}),
      character: () => launchCharacter(this.config, lastCharacter(this.support)), link, captureDir: join(this.dir, 'captures'),
      onStatus: (s) => this.avatarStates.push(stateText(s)) });
    const switcher = this.wireSwitch(link, avatar);
    await link.start();
    avatar.start();
    this.onAgentd = (s) => {
      if (!this.supervisor.coming) avatar.startIfStopped();
      if (s.kind === 'running') void switcher.agentdReady();
    };
  }

  /** What mock_host.py recorded of the shell's C3 messages. */
  sentToRenderer(): Record<string, unknown>[] {
    const run = join(this.support, 'run'), [file] = readdirSync(run).filter((f) => /^e2e-host-\d+\.jsonl$/.test(f));
    return readFileSync(join(run, file!), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { dir: string; msg: Record<string, unknown> })
      .filter((m) => m.dir === 'c2a').map((m) => m.msg);
  }

  get agentdLaunches(): number { return lines(join(this.stateDir, 'e2e-agentd-launches.jsonl')); }
  get companionLog(): string {
    const path = join(this.support, 'logs/companion.log');
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  }
  get runtimePath(): string { return join(this.stateDir, 'ui-runtime.json'); }

  async character(): Promise<string | null | undefined> {
    try {
      return (await new AgentdClient(this.runtimePath).json('GET', '/state')).body?.character as string | null | undefined;
    } catch {
      return undefined;
    }
  }

  waitRunning(seconds = START_TIMEOUT): Promise<boolean> {
    return until(seconds, () => this.supervisor.state.kind === 'running' && existsSync(this.runtimePath));
  }

  async stop(): Promise<void> {
    await this.avatar?.stop();
    this.link?.stop();
    await this.supervisor?.stop();
    for (const script of ['agentd_e2e.py', 'mock_host.py']) {
      try { execFileSync('/usr/bin/pkill', ['-9', '-f', `${script}.*${this.dir}`], { timeout: 30_000 }); } catch { /* none left */ }
    }
    delete process.env.AGENTD_DEV_CATALOG;
    await flushLogs();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Runs `body` on a new stack and stops it after; `windows` is why it is skipped on Windows. */
function e2e(name: string, seconds: number, body: (stack: Stack) => Promise<void>,
  options: { windows?: string; config?: Record<string, unknown> } = {}): void {
  test(name, { skip: SKIP || (process.platform === 'win32' && options.windows) || false, timeout: seconds * 1000 }, async () => {
    const stack = new Stack();
    try {
      stack.init(options.config);
      await body(stack);
    } finally {
      await stack.stop();
    }
  });
}

test('the shell starts in the display language config.json names: its first error, a config one, is in that language', { skip: SKIP, timeout: 60_000 }, async () => {
  // Without the bundle Electron shows a "no app" dialog and waits, so the test would only time out.
  const main = resolve(import.meta.dirname, '../dist/main.mjs');
  assert.ok(existsSync(main), `${main} is missing: build the shell (npm run build) before this test`);
  // Japanese, which no gate machine's system prefers, so a shell that missed the setting starts in another language.
  const dir = mkdtempSync(join(tmpdir(), 'e2e-language-'));
  const configPath = join(dir, 'config.json'), log = join(dir, 'logs', 'companion.log');
  writeFileSync(configPath, JSON.stringify({ ui_language: 'ja', support_dir: dir }));
  const shell = spawn(electronPath as unknown as string, [resolve(import.meta.dirname, '..'), '--config', configPath], { stdio: 'ignore' });
  try {
    const line = () => (existsSync(log) ? readFileSync(log, 'utf8').match(/ERROR config .*/)?.[0] : undefined);
    assert.ok(await until(30, () => line() !== undefined), `no config error in ${log}`);
    assert.equal(line(), `ERROR config ${i18n.t('appCommon:config.missingField', { key: 'agentd_dir', lng: 'ja' })}`);
  } finally {
    shell.kill('SIGKILL');
    // the killed shell's helper processes still write logs here for a moment
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

e2e('[recovery] agentd starts as the configured character and rebinds the same port after kill -9', 120, async (stack) => {
  stack.start();
  assert.ok(await stack.waitRunning(), `agentd not running: ${stack.states}`);
  assert.equal((await health(stack.port)).kind, 'ready');
  assert.equal(await stack.character(), 'aster');

  const old = stack.supervisor.pid!;
  process.kill(old, 'SIGKILL');
  assert.ok(await until(15, () => (stack.supervisor.pid ?? old) !== old), `agentd not running again within 15 s: ${stack.states}`);
  assert.ok(!stack.states.includes('portInUse'), `${stack.states}`);
  assert.equal(stack.agentdLaunches, 2);
  assert.equal((await health(stack.port)).kind, 'ready');
});

// Keep chat off here. Its engine can still hold its working directory when we quit as soon as agentd is ready.
e2e('a port held by another process is checked again and agentd starts once it is free', 150, async (stack) => {
  const holder: Server = createServer();
  await new Promise<void>((ok, bad) => holder.once('error', bad).listen({ host: '127.0.0.1', port: stack.port, exclusive: true }, ok));
  try {
    stack.start();
    // Each check waits for lsof, which takes seconds on a loaded machine.
    assert.ok(await until(START_TIMEOUT, () => stack.supervisor.state.kind === 'portInUse'), `agentd state ${stack.states}`);
    assert.ok(await until(START_TIMEOUT, () => stack.portChecks >= 3), `held-port checks ${stack.portChecks}`);
    assert.equal(stack.agentdLaunches, 0);
  } finally {
    await new Promise((r) => holder.close(r));
  }
  assert.ok(await stack.waitRunning(), `agentd not running after the port's release: ${stack.states}`);
  assert.equal(stack.agentdLaunches, 1);
}, { config: { plugins: { screen_awareness: false, light_ai: false } } });

e2e('[shutdown] a switch changes the renderer and agentd in the same processes; quit stops the renderer before agentd', 120, async (stack) => {
  stack.start();
  await stack.superviseRenderer();
  assert.ok(await until(15, () => stack.link!.connected), `no hello: ${stack.avatarStates}`);
  assert.ok(await stack.waitRunning(), `agentd not running: ${stack.states}`);
  assert.ok(await until(5, () => stack.switcher!.current === 'aster'), 'the switch never saw the hello');
  const pid = stack.link!.hello!.pid;
  assert.deepEqual(await stack.switcher!.switchOutcome('birch'), { kind: 'switched' });
  assert.deepEqual([stack.link!.currentCharacter, stack.link!.hello!.pid, await stack.character()], ['birch', pid, 'birch']);

  await stack.avatar!.stop();
  assert.equal(stack.supervisor.state.kind, 'running');
  assert.ok(gone(pid), `renderer ${pid} still runs`);
  assert.deepEqual(stack.sentToRenderer().at(-1), { v: 1, type: 'quit', reason: 'companion_exit' });
}, { windows: MOCK_RENDERER });

const SRC = (path: string) => JSON.stringify(pathToFileURL(join(REPO, 'app/electron/src', path)).href);

/** A shell for the cascade scenario: agentd and the renderer as index.ts wires them, and parent_watch.py as a local service runs it
 *  with a sleeper that writes its pid to argv[3]; writes the pids it has to argv[4]. */
const SHELL = `
import { spawn } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
const { AgentdSupervisor } = await import(${SRC('main/agentd/supervisor.ts')});
const { launchCharacter } = await import(${SRC('common/config.ts')});
const { loadConfig } = await import(${SRC('main/config.ts')});
const { HostLink, hostSocketPath } = await import(${SRC('main/renderer/link.ts')});
const { RendererSupervisor } = await import(${SRC('main/renderer/supervisor.ts')});
const [configPath, serverScript, watcherScript, sleeperPid, pidsPath] = process.argv.slice(2);
const config = loadConfig(configPath);
const agentd = new AgentdSupervisor({ config, serverScript, character: launchCharacter(config, undefined), privacyConfigPath: configPath });
const link = new HostLink({ path: hostSocketPath(config.supportDir, process.getuid()), transport: 'unix', pid: process.pid, build: { git: 'e2e', version: 'e2e' },
  fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} });
await link.start();
const renderer = new RendererSupervisor({ config, settings: () => ({}), state: () => ({}), character: () => launchCharacter(config, undefined), link,
  captureDir: config.supportDir });
renderer.start();
agentd.start();
const sleeper = 'import os, sys, time; open(sys.argv[1], "w").write(str(os.getpid())); time.sleep(600)';
const watcher = spawn(config.python, [watcherScript, '--agentd-dir', config.agentdDir, '--parent-pid', String(process.pid), '--', config.python, '-I', '-c', sleeper, sleeperPid],
  { stdio: 'ignore' });
setInterval(() => {
  writeFileSync(pidsPath + '.tmp', JSON.stringify({ agentd: agentd.pid, renderer: renderer.pid, watcher: watcher.pid }));
  renameSync(pidsPath + '.tmp', pidsPath); // the test reads it while this runs; a plain overwrite can be read empty
}, 100);
`;

e2e('cascade: after the shell is killed with SIGKILL its agentd, renderer and parent_watch.py (with its command) all exit', 120, async (stack) => {
  const script = join(stack.dir, 'shell.mjs'), pidsPath = join(stack.dir, 'shell-pids.json'), sleeperPath = join(stack.dir, 'sleeper.pid');
  writeFileSync(script, SHELL);
  const shell = spawn(process.execPath, [script, stack.configPath, join(FIXTURES, 'agentd_e2e.py'),
    join(REPO, 'app/Resources/parent_watch.py'), sleeperPath, pidsPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  shell.stderr!.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
  let pids: Record<string, number | undefined> = {};
  try {
    assert.ok(await until(START_TIMEOUT, () => {
      if (!existsSync(pidsPath) || !existsSync(sleeperPath) || readFileSync(sleeperPath, 'utf8') === '') return false;
      pids = { ...JSON.parse(readFileSync(pidsPath, 'utf8')) as Record<string, number | undefined>, sleeper: Number(readFileSync(sleeperPath, 'utf8')) };
      return ['agentd', 'renderer', 'watcher', 'sleeper'].every((k) => pids[k] !== undefined);
    }), `the shell's children did not all run: ${JSON.stringify(pids)}\n${stderr}`);
    const children = Object.values(pids) as number[];
    assert.ok(children.every((pid) => !gone(pid)), JSON.stringify(pids));
    process.kill(shell.pid!, 'SIGKILL');
    assert.ok(await until(15, () => children.every(gone)),
      `left after the shell's SIGKILL: ${JSON.stringify(Object.fromEntries(Object.entries(pids).filter(([, pid]) => !gone(pid!))))}`);
  } finally {
    shell.kill('SIGKILL');
    for (const pid of Object.values(pids)) if (pid !== undefined && !gone(pid)) process.kill(pid, 'SIGKILL');
  }
}, { windows: MOCK_RENDERER });

/** POSTs `json` to agentd as a hook does, with the hook token; resolves with agentd's reply once it answers. */
function hookPost(port: number, token: string, path: string, json: unknown): Promise<{ status: number; body: unknown }> {
  const data = Buffer.from(JSON.stringify(json));
  return new Promise((ok, bad) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => ok({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', bad);
    req.end(data);
  });
}

e2e('[approval] a Claude PermissionRequest is pending in GET /approvals through the bridge, decided through it, answered to the hook as allow and no longer pending', 120, async (stack) => {
  stack.start();
  assert.ok(await stack.waitRunning(), `agentd not running: ${stack.states}`);
  const ctx = { surface: 'main', routes, agentd: new AgentdClient(stack.runtimePath) } as unknown as OpsContext;
  const ops = new Map(Object.entries(agentdOps(ctx)));
  const bridge = async (...args: unknown[]) => await handle('main', { mainFrame: true, origin: ORIGIN }, { op: 'agentd.request', args }, ops,
    new PageSession(() => {}));
  const pending = async () => {
    const reply = await bridge('GET', '/approvals');
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return ((reply as { value: { body: { approvals: Record<string, unknown>[] } } }).value.body.approvals);
  };
  assert.deepEqual(await pending(), []);

  const token = readFileSync(join(stack.stateDir, 'hook.token'), 'utf8').trim();
  const hook = hookPost(stack.port, token, '/hook/claude', { hook_event_name: 'PermissionRequest', session_id: 'e2e-approval', cwd: stack.dir,
    tool_name: 'Write', tool_input: { file_path: join(stack.dir, 'a.txt'), content: 'x' } });
  let approvals: Record<string, unknown>[] = [];
  assert.ok(await until(10, async () => (approvals = await pending()).length === 1), `approvals: ${JSON.stringify(approvals)}`);
  const card = approvals[0]!;
  assert.equal(card.status, 'pending');
  assert.equal(card.tool_summary, join(stack.dir, 'a.txt'));

  assert.deepEqual(await bridge('POST', `/approvals/${card.request_id as string}/decision`, { decision: 'allow', generation: card.generation }),
    { ok: true, value: { status: 200, body: { ok: true } } });
  assert.deepEqual(await hook, { status: 200, body: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } } });
  assert.deepEqual(await pending(), []);
  const again = await bridge('POST', `/approvals/${card.request_id as string}/decision`, { decision: 'deny', generation: card.generation });
  assert.equal((again as { value: { error?: { code: string } } }).value.error?.code, 'already_decided', JSON.stringify(again));
}, { config: { plugins: { coding_sessions: true } } });

// The macOS gate (electron-e2e) takes no skipped scenario.
if (process.platform === 'win32') test('[shutdown] Windows: agentd, the real efw.exe and the real ac-helper.exe run together, a switch and back keeps the efw process, and none is left after the stop',
  { skip: SKIP || REAL_EFW || REAL_HELPER, timeout: 240_000 }, async () => {
    const stack = new Stack();
    // As a packaged run: agentd and efw both take the characters from the library, whose every inventoried file agentd checks.
    stack.init({ character_catalog: EFW_LIBRARY, avatar_executable: EFW });
    const { config, support } = stack, first = config.character, second = config.characters.find((c) => c.id !== first && c.renderEnabled !== false)!.id;
    const states: string[] = [];
    const link = stack.link = new HostLink({ path: hostPipePath(support), transport: 'pipe', pid: process.pid, build: { git: 'e2e', version: 'e2e' },
      fps: () => ({ userFps: 60, batteryLow: true }), log: stack.log });
    const renderer = stack.avatar = new RendererSupervisor({ config, settings: () => ({}), state: () => ({}), character: () => launchCharacter(config, lastCharacter(support)), link,
      captureDir: join(stack.dir, 'captures'), platform: 'windows', prefix: ['--offscreen'], onStatus: (s) => states.push(stateText(s)) });
    const helper = new HelperSupervisor({ executable: HELPER, supportDir: support, agentdStateDir: config.agentdStateDir, clientVersion: 'e2e', onStatus: (s) => states.push(`helper ${stateText(s)}`) });
    const switcher = stack.wireSwitch(link, renderer);
    try {
      await link.start();
      renderer.start();
      helper.start();
      stack.start();
      assert.ok(await stack.waitRunning(), `agentd not running: ${stack.states}\n${stack.companionLog}`);
      await switcher.agentdReady();
      assert.ok(await until(60, () => link.connected && link.lastPipeline !== null && switcher.current === first), `${states}\n${stack.companionLog}`);
      assert.ok(await until(10, () => helper.state.kind === 'running'), `${states}\n${stack.companionLog}`);
      assert.deepEqual([link.hello?.pid, helper.hello?.pid], [renderer.pid, helper.pid]);
      const pids = [stack.supervisor.pid!, renderer.pid!, helper.pid!];
      for (const to of [second, first]) {
        assert.deepEqual(await switcher.switchOutcome(to), { kind: 'switched' }, `${JSON.stringify(switcher.failure)}\n${states}`);
        assert.deepEqual([link.currentCharacter, link.hello?.pid, await stack.character()], [to, pids[1], to]);
      }
      await renderer.stop();
      await helper.stop();
      await stack.supervisor.stop();
      assert.ok(await until(5, () => pids.every(gone)), `left: ${pids}`);
    } finally {
      await helper.stop();
      await stack.stop();
    }
  });
