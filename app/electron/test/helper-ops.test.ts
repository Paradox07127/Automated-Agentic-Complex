import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { test } from 'node:test';
import { handle, type Reply, type Surface } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { AgentdClient } from '../src/main/agentd/client.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { type Commands, systemCommands } from '../src/main/ops/jump.ts';
import { windowsFolders, windowsTerminalLaunch, windowsTerminalPaths } from '../src/main/platform/index.ts';
import { opsContext } from './ops-context.ts';

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });
const err = (code: string): FakeAnswer => ({ ok: false, error: { code, message: code } });

/** Answers each op from its table entry; an op without one answers `unsupported`, as a helper that lacks it. */
class FakeHelper {
  readonly requests: [string, Record<string, unknown>][] = [];
  private readonly table: Record<string, FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer)>;
  constructor(table: Record<string, FakeAnswer | ((params: Record<string, unknown>) => FakeAnswer)>) {
    this.table = table;
  }
  async request(op: string, params: Record<string, unknown> = {}): Promise<FakeAnswer> {
    this.requests.push([op, params]);
    const entry = this.table[op];
    if (entry === undefined) return err('unsupported');
    return typeof entry === 'function' ? entry(params) : entry;
  }
  ops(): string[] {
    return this.requests.map(([op]) => op);
  }
}

interface Fakes {
  helper?: OpsContext['helper'];
  platform?: 'mac' | 'windows';
  sessions?: unknown;
  sessionsStatus?: number;
  confirm?: boolean;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (path: string) => Promise<string>;
  loginItem?: boolean | null;
  run?: Commands['run'];
  executables?: string[];
  /** The context's surface; `main` when absent. */
  surface?: Surface;
  openMain?: OpsContext['openMain'];
  grantGuide?: OpsContext['grantGuide'];
}

function setup(f: Fakes = {}) {
  const calls: string[] = [], lines: string[] = [], routes_: string[] = [];
  const none = join(tmpdir(), 'helper-ops-none');
  const ctx = opsContext(none, {
    surface: f.surface ?? 'main', config: { path: join(none, 'config.json'), supportDir: null, devResources: null },
    agentd: { json: async (method: string, path: string) => {
      calls.push(`agentd ${method} ${path}`);
      return { status: f.sessionsStatus ?? 200, body: { sessions: f.sessions ?? [] } };
    } } as unknown as AgentdClient,
    confirm: async (text) => { calls.push(`confirm ${text}`); return f.confirm ?? true; },
    shell: {
      openExternal: f.openExternal ?? (async (url) => { calls.push(`openExternal ${url}`); }),
      openPath: f.openPath ?? (async (path) => { calls.push(`openPath ${path}`); return ''; }),
      showItemInFolder: () => {},
    },
    loginItem: { enabled: () => (f.loginItem === undefined ? false : f.loginItem), set: (on) => { calls.push(`loginItem ${on}`); } },
    log: (line) => lines.push(line),
    helper: f.helper,
    openMain: f.openMain,
    grantGuide: f.grantGuide,
    platform: f.platform ?? 'mac',
    commands: {
      executable: (paths) => paths.find((p) => (f.executables ?? []).includes(p)) ?? null,
      run: async (file, args, ...rest) => {
        calls.push(`run ${file} ${args.join(' ')}`);
        return f.run ? f.run(file, args, ...rest) : { ok: true, stdout: '' };
      },
    },
  });
  // The page's `window.onRoute` gets each pushed route.
  const ops = registry(ctx), page = new PageSession((_id, _stream, _kind, payload) => { if (payload?.event === 'route') routes_.push(payload.data); });
  page.onRoute(page.generation, 1);
  const call = (op: string, args: unknown[] = [], surface: Surface = f.surface ?? 'main') =>
    handle(surface, { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page) as Promise<Reply>;
  return { calls, lines, routes: routes_, call };
}

const value = (r: Reply) => {
  assert.ok(r.ok, JSON.stringify(r));
  return r.value;
};
const failure = (r: Reply) => {
  assert.ok(!r.ok, JSON.stringify(r));
  return r.error;
};

test('permissions.request asks the helper for that one permission and answers its state; Windows never asks for notifications', async () => {
  const helper = new FakeHelper({ 'permissions.request': (p) => ok({ state: p.kind === 'inputMonitoring' ? 'notApplicable'
    : p.kind === 'notifications' ? 'granted' : 'denied' }) });
  const { call } = setup({ helper });
  assert.equal(value(await call('permissions.request', ['microphone'])), 'denied');
  assert.equal(value(await call('permissions.request', ['screenRecording'])), 'denied');
  assert.equal(value(await call('permissions.request', ['inputMonitoring'])), 'unsupported');
  assert.equal(value(await call('permissions.request', ['notifications'])), 'granted');
  const windows = new FakeHelper({ 'permissions.request': ok({ state: 'granted' }) });
  assert.equal(value(await setup({ helper: windows, platform: 'windows' }).call('permissions.request', ['notifications'])), 'unsupported');
  assert.deepEqual(windows.requests, []);
  assert.deepEqual(helper.requests,[['permissions.request', { kind: 'microphone' }], ['permissions.request', { kind: 'screenRecording' }],
    ['permissions.request', { kind: 'inputMonitoring' }], ['permissions.request', { kind: 'notifications' }]]);
  assert.deepEqual(failure(await call('permissions.request', ['camera'])), { code: 'invalid_args', detail: 'permission kind' });
  assert.equal(helper.requests.length, 4);
});

test('permissions.openSettings on Windows opens the microphone and notifications pages; other panes and a failed open fail', async () => {
  const win = setup({ platform: 'windows' });
  assert.equal(value(await win.call('permissions.openSettings', ['microphone'])), null);
  assert.equal(value(await win.call('permissions.openSettings', ['notifications'])), null);
  assert.deepEqual(win.calls, ['openExternal ms-settings:privacy-microphone', 'openExternal ms-settings:notifications']);
  assert.deepEqual(failure(await win.call('permissions.openSettings', ['accessibility'])), { code: 'failed', detail: '无法自动打开系统设置，请手动前往系统隐私设置进行授权' });
  const broken = setup({ openExternal: async () => { throw new Error('no handler'); } });
  assert.deepEqual(failure(await broken.call('permissions.openSettings', ['microphone'])), { code: 'failed', detail: '无法自动打开系统设置，请手动前往系统隐私设置进行授权' });
});

const session = (id: string, origin: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => ({
  session_id: id, own: false, target: 'claude', cwd: null, state: 'idle', updated_at: 1, title: null, origin, ...extra,
});

test('an own session opens on the main window\'s sessions route, there and from the panels through openMain', async () => {
  const sessions = [session('mine 1', null, { own: true, cwd: '/work/mine' })];
  const main = setup({ sessions });
  assert.equal(value(await main.call('open.jumpToSession', ['mine 1'])), null);
  assert.deepEqual(main.routes, ['/overview?sel=mine%201&focus=task-mine%201']);
  assert.deepEqual(main.calls, ['agentd GET /sessions']);
  const opened: string[] = [];
  const stack = setup({ sessions, surface: 'stack', openMain: (route) => { opened.push(route); } });
  assert.equal(value(await stack.call('open.jumpToSession', ['mine 1'])), null);
  assert.deepEqual([opened, stack.routes], [['/overview?sel=mine%201&focus=task-mine%201'], []]);
  // Another tool's session still jumps to its terminal.
  const other = setup({ sessions: [session('theirs', null)], surface: 'stack', openMain: (route) => { opened.push(route); } });
  assert.equal(failure(await other.call('open.jumpToSession', ['theirs'])).detail, '当前会话无可用跳转方式');
  assert.equal(opened.length, 1);
  // Without a main window to open.
  const none = setup({ sessions, surface: 'stack' });
  assert.equal(failure(await none.call('open.jumpToSession', ['mine 1'])).detail, '当前会话无可用跳转方式');
  assert.deepEqual(none.routes, []);
});

test('open.jumpToSession on Windows brings the window of the session\'s console forward: Windows Terminal with its tab, a console window, an IDE', async () => {
  // agentd records the agent CLI's pid; Windows Terminal and a classic console set no TERM_PROGRAM, VS Code's terminal sets vscode.
  const sessions = [session('wt', { kind: 'unknown', pid: 51 }), session('conhost', { kind: 'unknown', pid: 52 }),
    session('vscode', { kind: 'unknown', term_program: 'vscode', pid: 53 })];
  const found: Record<number, Record<string, unknown>> = {
    51: { window: 'terminal', pid: 900, activated: true, tab_selected: true },
    52: { window: 'console', pid: 52, activated: true, tab_selected: null },
    53: { window: 'app', pid: 700, activated: true, tab_selected: null },
  };
  const helper = new FakeHelper({ 'console.focus': (p) => ok(found[p.pid as number]!) });
  const { call } = setup({ helper, sessions, platform: 'windows' });
  for (const id of ['wt', 'conhost', 'vscode']) assert.equal(value(await call('open.jumpToSession', [id])), null, id);
  assert.deepEqual(helper.requests, [['console.focus', { pid: 51 }], ['console.focus', { pid: 52 }], ['console.focus', { pid: 53 }]]);
  const text = async (reply: FakeAnswer) =>
    failure(await setup({ helper: new FakeHelper({ 'console.focus': reply }), sessions, platform: 'windows' }).call('open.jumpToSession', ['wt'])).detail;
  assert.equal(await text(ok({ window: 'terminal', pid: 900, activated: true, tab_selected: false })), '已切换至终端窗口，但未能定位到会话所在的标签页');
  assert.equal(await text(ok({ window: 'console', pid: 51, activated: false, tab_selected: null })), 'Windows 未允许将会话窗口切换至前台，请在任务栏中手动点击该窗口');
  assert.equal(await text(ok({ window: null, pid: null, activated: false, tab_selected: null })), '未找到进程 51 所属应用');
  assert.equal(await text(err('process_gone')), '会话的进程已退出，它所在的终端可能已关闭');
  // macOS keeps activating the process or its nearest ancestor with a window.
  const mac = new FakeHelper({ 'apps.activate': ok({ activated: true, pid: 1 }) });
  assert.equal(value(await setup({ helper: mac, sessions }).call('open.jumpToSession', ['vscode'])), null);
  assert.deepEqual(mac.requests, [['apps.activate', { pid: 53, ancestors: true }]]);
});

test('a Windows app that runs but may not come to the front is told apart from one that is not running', async () => {
  const sessions = [session('code', { kind: 'vscode', bundle_id: 'com.microsoft.VSCode' })];
  const text = async (apps: unknown[], reply: FakeAnswer) =>
    failure(await setup({ helper: new FakeHelper({ 'apps.running': ok({ apps }), 'apps.activate': reply }), sessions, platform: 'windows' })
      .call('open.jumpToSession', ['code'])).detail;
  const code = [{ pid: 70, app_id: 'code.exe', path: 'C:\\VS\\Code.exe' }];
  const refused = await text(code, ok({ activated: false, pid: 70 }));
  assert.equal(refused, 'Windows 未允许将会话窗口切换至前台，请在任务栏中手动点击该窗口');
  const absent = await text([], ok({ activated: false, pid: null }));
  assert.ok(absent?.includes('VS Code'), absent);
  assert.equal(await text(code, ok({ activated: false, pid: null })), absent);
  assert.equal(await text(code, err('process_gone')), absent);
});

test('a jump to a JetBrains IDE on Windows activates the IDE, not an app installed beside it under LocalAppData\\Programs', async () => {
  const { localAppData, programFiles } = windowsFolders(process.env);
  const sessions = [session('ide', { kind: 'unknown', bundle_id: 'com.jetbrains.pycharm' })];
  const programs = (...parts: string[]) => win32.join(localAppData, 'Programs', ...parts);
  const beside = [{ pid: 70, app_id: 'code.exe', path: programs('Microsoft VS Code', 'Code.exe') },
    { pid: 71, app_id: 'cursor.exe', path: programs('cursor', 'Cursor.exe') }];
  const activated = async (apps: unknown[]) => {
    const helper = new FakeHelper({ 'apps.running': ok({ apps }), 'apps.activate': ok({ activated: true, pid: 1 }) });
    const reply = await setup({ helper, sessions, platform: 'windows' }).call('open.jumpToSession', ['ide']);
    return [reply.ok, helper.requests.filter(([op]) => op === 'apps.activate').map(([, p]) => p.pid)];
  };
  assert.deepEqual(await activated([...beside, { pid: 80, app_id: 'pycharm64.exe', path: programs('PyCharm Professional', 'bin', 'pycharm64.exe') }]),
    [true, [80]], 'Toolbox\'s install, by its exe name');
  assert.deepEqual(await activated([...beside, { pid: 81, app_id: 'fleet.exe', path: win32.join(programFiles, 'JetBrains', 'Fleet', 'Fleet.exe') }]),
    [true, [81]], 'one under Program Files\\JetBrains, by its folder');
  assert.deepEqual(await activated(beside), [false, []], 'no IDE runs: nothing else comes forward');
});

test('open.runInTerminal checks the command, asks first, then has Terminal run it', async () => {
  const { calls, call } = setup();
  assert.equal(value(await call('open.runInTerminal', ['echo "a\\b"'])), null);
  assert.deepEqual(calls, ['confirm 确认在终端运行以下命令？\n\necho "a\\b"',
    'run /usr/bin/osascript -e tell application "Terminal"\nactivate\ndo script "echo \\"a\\\\b\\""\nend tell']);
  for (const bad of ['', 'a\nb', 'a‮b', 'a b', 'x'.repeat(4097), 42]) {
    assert.deepEqual(failure(await call('open.runInTerminal', [bad])), { code: 'invalid_args', detail: 'a one-line command' }, String(bad));
  }
  assert.deepEqual(failure(await setup({ confirm: false }).call('open.runInTerminal', ['ls'])), { code: 'declined', detail: 'open.runInTerminal' });
});

test('open.runInTerminal on Windows asks first, then opens a Windows Terminal tab in the home folder, else a cmd.exe window', async () => {
  const wt = windowsTerminalPaths(process.env).at(-1)!;
  const tab = setup({ platform: 'windows', executables: [wt] });
  assert.equal(value(await tab.call('open.runInTerminal', ['dir "C:\\a b"'])), null);
  const launch = windowsTerminalLaunch('dir "C:\\a b"', homedir(), wt);
  assert.deepEqual(tab.calls, ['confirm 确认在终端运行以下命令？\n\ndir "C:\\a b"', `run ${wt} ${launch.args.join(' ')}`]);
  assert.equal(launch.file, wt);
  const window = setup({ platform: 'windows' });
  assert.equal(value(await window.call('open.runInTerminal', ['dir'])), null);
  assert.ok(window.calls[1]!.startsWith(`run ${windowsTerminalLaunch('dir', homedir(), null).file} `), window.calls[1]);
  assert.deepEqual(failure(await setup({ platform: 'windows', confirm: false }).call('open.runInTerminal', ['dir'])),
    { code: 'declined', detail: 'open.runInTerminal' });
  const broken = setup({ platform: 'windows', run: async () => ({ ok: false, message: '无法启动 powershell.exe' }) });
  assert.deepEqual(failure(await broken.call('open.runInTerminal', ['dir'])), { code: 'failed', detail: '终端出错：无法启动 powershell.exe' });
});

test('open.runInTerminal starts Windows Terminal with its window shown; every other program stays without one', async (t) => {
  const started: [string, boolean | undefined][] = [];
  t.mock.method(childProcess, 'spawn', ((file: string, _args: string[], options: { windowsHide?: boolean }) => {
    started.push([file, options.windowsHide]);
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
    setImmediate(() => child.emit('close', 0));
    return child;
  }) as unknown as typeof childProcess.spawn);
  syncBuiltinESMExports();
  try {
    const wt = windowsTerminalPaths(process.env).at(-1)!, { run } = systemCommands;
    assert.equal(value(await setup({ platform: 'windows', executables: [wt], run }).call('open.runInTerminal', ['dir'])), null);
    assert.equal(value(await setup({ platform: 'windows', run }).call('open.runInTerminal', ['dir'])), null);
    assert.deepEqual(await run('tmux', ['-V']), { ok: true, stdout: '' });
    assert.deepEqual(started, [[wt, false], [windowsTerminalLaunch('dir', homedir(), null).file, true], ['tmux', true]]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a Windows Terminal tab gets the command as one argument cmd.exe /s /k runs as typed; wt\'s own ; is escaped', () => {
  const env = { SystemRoot: 'C:\\Windows' }, cwd = 'C:\\Users\\张 三\\项目;x';
  const command = 'cd "C:\\Program Files\\工具\\" && echo "a b" & echo 1;2 \\; it\'s 100% \\';
  assert.deepEqual(windowsTerminalLaunch(command, cwd, 'C:\\WindowsApps\\wt.exe', env), { file: 'C:\\WindowsApps\\wt.exe',
    args: ['-w', '0', 'new-tab', '-d', 'C:\\Users\\张 三\\项目\\;x', 'C:\\Windows\\System32\\cmd.exe', '/s', '/k',
      ' cd "C:\\Program Files\\工具\\" && echo "a b" & echo 1\\;2 \\\\; it\'s 100% \\'] });
});

test('without Windows Terminal, Windows PowerShell starts cmd.exe /s /k in a window of its own, each string a quoted literal', () => {
  const env = { SystemRoot: 'D:\\Win' }, cwd = 'C:\\Users\\O\'Brien\\项目';
  const launch = windowsTerminalLaunch('echo "it\'s" ‘ok’ & dir', cwd, null, env);
  assert.equal(launch.file, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(launch.args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
  assert.equal(Buffer.from(launch.args.at(-1)!, 'base64').toString('utf16le'),
    "$i = New-Object System.Diagnostics.ProcessStartInfo 'D:\\Win\\System32\\cmd.exe', '/s /k \" echo \"it''s\" ‘‘ok’’ & dir\"'\n"
    + "$i.WorkingDirectory = 'C:\\Users\\O''Brien\\项目'\n$i.UseShellExecute = $true\n[void][System.Diagnostics.Process]::Start($i)");
});
