// The ops that go through the platform helper (C12): `permissions.*`,
// `open.jumpToSession` and `runInTerminal`, against a fake helper that records its requests and answers
// from a table. Nothing here asks the real system: no prompt, no app activation, no terminal.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle, type Reply, type Surface } from '../src/common/bridge.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { jumpPlan, parseSessions } from '../src/common/session-jump.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { AgentdClient } from '../src/main/agentd/client.ts';
import { type HelperReply, localError } from '../src/main/helper/client.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { desktopLocalId, type RunResult, systemCommands, windowsApp } from '../src/main/ops/jump.ts';
import { windowsTerminalLaunch, windowsTerminalPaths } from '../src/main/platform/index.ts';
import { jumpKinds } from '../src/main/platform/jump.ts';

const ok = (result: Record<string, unknown>): HelperReply => ({ ok: true, result });
const err = (code: string): HelperReply => ({ ok: false, error: { code, message: code } });

/** Answers each op from its table entry; an op without one answers `unsupported`, as a helper that lacks it. */
class FakeHelper {
  readonly requests: [string, Record<string, unknown>][] = [];
  private readonly table: Record<string, HelperReply | ((params: Record<string, unknown>) => HelperReply)>;
  constructor(table: Record<string, HelperReply | ((params: Record<string, unknown>) => HelperReply)>) {
    this.table = table;
  }
  async request(op: string, params: Record<string, unknown> = {}): Promise<HelperReply> {
    this.requests.push([op, params]);
    const entry = this.table[op];
    if (entry === undefined) return err('unsupported');
    return typeof entry === 'function' ? entry(params) : entry;
  }
  ops(): string[] {
    return this.requests.map(([op]) => op);
  }
}

/** The supervisor's answer while no helper runs. */
const exited = { request: async () => localError('helper_exited', 'the helper is not running') };

interface Fakes {
  helper?: OpsContext['helper'];
  platform?: 'mac' | 'windows';
  sessions?: unknown;
  sessionsStatus?: number;
  confirm?: boolean;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (path: string) => Promise<string>;
  loginItem?: boolean | null;
  run?: (file: string, args: string[], limit?: number | null) => Promise<RunResult>;
  executables?: string[];
  /** The context's surface; `main` when absent. */
  surface?: Surface;
  openMain?: OpsContext['openMain'];
  grantGuide?: OpsContext['grantGuide'];
}

function setup(f: Fakes = {}) {
  const calls: string[] = [], lines: string[] = [], routes_: string[] = [];
  const ctx: OpsContext = {
    surface: f.surface ?? 'main', routes, config: { path: join(tmpdir(), 'helper-ops-none', 'config.json'), supportDir: null, devResources: null },
    agentd: { json: async (method: string, path: string) => {
      calls.push(`agentd ${method} ${path}`);
      return { status: f.sessionsStatus ?? 200, body: { sessions: f.sessions ?? [] } };
    } } as unknown as AgentdClient,
    store: null, diag: null, supervisor: null, library: null,
    confirm: async (text) => { calls.push(`confirm ${text}`); return f.confirm ?? true; },
    shell: {
      openExternal: f.openExternal ?? (async (url) => { calls.push(`openExternal ${url}`); }),
      openPath: f.openPath ?? (async (path) => { calls.push(`openPath ${path}`); return ''; }),
      showItemInFolder: () => {},
    },
    clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => false },
    app: { version: '0.0.0', os: 'test' },
    loginItem: { enabled: () => (f.loginItem === undefined ? false : f.loginItem), set: (on) => { calls.push(`loginItem ${on}`); } },
    settingsChanges: silentSource,
    log: (line) => lines.push(line),
    helper: f.helper,
    openMain: f.openMain,
    grantGuide: f.grantGuide,
    platform: f.platform ?? 'mac',
    commands: {
      executable: (paths) => paths.find((p) => (f.executables ?? []).includes(p)) ?? null,
      run: async (file, args, limit) => {
        calls.push(`run ${file} ${args.join(' ')}`);
        return f.run ? f.run(file, args, limit) : { ok: true, stdout: '' };
      },
    },
  };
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

const READINGS = { accessibility: 'denied', screenRecording: 'granted', microphone: 'notDetermined', automation: 'denied',
  inputMonitoring: 'notApplicable', notifications: 'denied', browserAutomation: 'notDetermined' };
const STATUS = ok(READINGS);

test('permissions.status reads the helper and answers in the web page\'s values, notifications among them', async () => {
  const helper = new FakeHelper({ 'permissions.status': STATUS });
  const { call } = setup({ helper });
  assert.deepEqual(value(await call('permissions.status')), {
    // WebPermissions.status: a missing screen recording or accessibility grant reads as not determined.
    accessibility: 'notDetermined', screenRecording: 'granted', microphone: 'notDetermined', automation: 'denied',
    browserAutomation: 'notDetermined', inputMonitoring: 'unsupported', notifications: 'denied',
  });
  assert.deepEqual(helper.requests, [['permissions.status', {}]], 'never permissions.request');
});

test('permissions.status: the notification grant the helper reads, unsupported outside an app; Windows has the microphone and notifications', async () => {
  const notifications = async (reading: string) => (value(await setup({ helper: new FakeHelper({ 'permissions.status':
    ok({ ...READINGS, notifications: reading }) }) }).call('permissions.status')) as Record<string, unknown>).notifications;
  for (const reading of ['granted', 'denied', 'notDetermined']) assert.equal(await notifications(reading), reading);
  assert.equal(await notifications('notApplicable'), 'unsupported');
  const helper = new FakeHelper({ 'permissions.status': STATUS });
  assert.deepEqual(value(await setup({ helper, platform: 'windows' }).call('permissions.status')), { microphone: 'notDetermined', notifications: 'denied' });
  assert.deepEqual(value(await setup({ helper: null, platform: 'windows' }).call('permissions.status')), { microphone: 'unsupported', notifications: 'unsupported' });
});

test('permissions.status without an answer from the helper reads every helper permission as unsupported', async () => {
  const unsupported = { accessibility: 'unsupported', screenRecording: 'unsupported', microphone: 'unsupported', automation: 'unsupported',
    browserAutomation: 'unsupported', inputMonitoring: 'unsupported', notifications: 'unsupported' };
  for (const helper of [new FakeHelper({ 'permissions.status': err('internal') }), exited, null]) {
    assert.deepEqual(value(await setup({ helper }).call('permissions.status')), unsupported);
  }
});

test('settings.microphones lists the helper\'s inputs, the default marked; none without an answer from the helper', async () => {
  const helper = new FakeHelper({ 'mic.devices': ok({ devices: [{ id: 'BuiltIn', name: 'MacBook Pro 麦克风', default: true },
    { id: 'USB-Headset', name: 'USB Headset', default: false }] }) });
  assert.deepEqual(value(await setup({ helper }).call('settings.microphones')),
    [{ id: 'BuiltIn', name: 'MacBook Pro 麦克风', isDefault: true }, { id: 'USB-Headset', name: 'USB Headset', isDefault: false }]);
  assert.deepEqual(helper.requests, [['mic.devices', {}]], 'opens no input');
  for (const none of [new FakeHelper({}), exited, null]) assert.deepEqual(value(await setup({ helper: none }).call('settings.microphones')), []);
});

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

test('permissions.request answers unsupported when the helper fails or is not there', async () => {
  for (const helper of [new FakeHelper({ 'permissions.request': err('internal') }), exited, null]) {
    assert.equal(value(await setup({ helper }).call('permissions.request', ['accessibility'])), 'unsupported');
  }
});

test('permissions.openSettings opens its System Settings pane; screen recording and accessibility ask once first', async () => {
  const helper = new FakeHelper({});
  const { calls, call } = setup({ helper });
  for (const pane of ['screenRecording', 'accessibility', 'microphone', 'automation', 'inputMonitoring', 'notifications', 'loginItems']) {
    assert.equal(value(await call('permissions.openSettings', [pane])), null);
  }
  const security = 'openExternal x-apple.systempreferences:com.apple.preference.security?';
  assert.deepEqual(calls, [`${security}Privacy_ScreenCapture`, `${security}Privacy_Accessibility`, `${security}Privacy_Microphone`,
    `${security}Privacy_Automation`, `${security}Privacy_ListenEvent`,
    'openExternal x-apple.systempreferences:com.apple.Notifications-Settings.extension',
    'openExternal x-apple.systempreferences:com.apple.LoginItems-Settings.extension']);
  assert.deepEqual(helper.requests, [['permissions.request', { kind: 'screenRecording' }], ['permissions.request', { kind: 'accessibility' }]]);
  assert.deepEqual(failure(await call('permissions.openSettings', ['camera'])), { code: 'invalid_args', detail: 'settings pane' });
});

test('permissions.guide asks for the grant before it opens the pane only where the list takes no drop', async () => {
  for (const drops of [true, false]) {
    const helper = new FakeHelper({ 'permissions.request': ok({ state: 'denied' }) });
    const { calls, call } = setup({ helper, grantGuide: { drops, open: async (kind) => { calls.push(`guide ${kind}`); return 'granted'; } } });
    assert.equal(value(await call('permissions.guide', ['inputMonitoring', { x: 0, y: 0, width: 10, height: 10 }])), 'granted');
    assert.deepEqual(helper.requests, drops ? [] : [['permissions.request', { kind: 'inputMonitoring' }]]);
    assert.deepEqual(calls, ['openExternal x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent', 'guide inputMonitoring']);
  }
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

test('open.jumpToSession focuses a Terminal tab through the helper once Terminal runs', async () => {
  const sessions = [session('s1', { kind: 'terminal', term_program: 'Apple_Terminal', tty: '/dev/ttys004' })];
  const running = ok({ apps: [{ pid: 9, name: 'Terminal', app_id: 'com.apple.Terminal' }] });
  const helper = new FakeHelper({ 'apps.running': running, 'terminal.focus': ok({ focused: true }) });
  const { call } = setup({ helper, sessions });
  assert.equal(value(await call('open.jumpToSession', ['s1'])), null);
  assert.deepEqual(helper.requests, [['apps.running', {}], ['terminal.focus', { app: 'terminal', tty: '/dev/ttys004' }]]);
  const text = async (table: ConstructorParameters<typeof FakeHelper>[0]) =>
    failure(await setup({ helper: new FakeHelper(table), sessions }).call('open.jumpToSession', ['s1'])).detail;
  assert.equal(await text({ 'apps.running': running, 'terminal.focus': ok({ focused: false }) }), 'Terminal 中未找到该会话');
  assert.equal(await text({ 'apps.running': running, 'terminal.focus': err('not_found') }), 'Terminal 中未找到该会话');
  assert.equal(await text({ 'apps.running': running, 'terminal.focus': err('automation_denied') }), '请在系统设置中允许 Agentic Complex 控制 Terminal');
  assert.equal(await text({ 'apps.running': ok({ apps: [] }) }), 'Terminal 未运行');
});

test('open.jumpToSession activates the session\'s app or process, and says why when it cannot', async () => {
  const sessions = [session('pid', { kind: 'unknown', pid: 4321 }), session('app', { kind: 'unknown', bundle_id: 'com.example.ide' }),
    session('mine', null, { own: true })];
  const helper = new FakeHelper({ 'apps.activate': ok({ activated: true, pid: 4000 }) });
  const { call } = setup({ helper, sessions });
  assert.equal(value(await call('open.jumpToSession', ['pid'])), null);
  assert.equal(value(await call('open.jumpToSession', ['app'])), null);
  assert.deepEqual(helper.requests, [['apps.activate', { pid: 4321, ancestors: true }], ['apps.activate', { app_id: 'com.example.ide' }]]);
  const off = setup({ helper: new FakeHelper({ 'apps.activate': ok({ activated: false, pid: null }) }), sessions });
  assert.equal(failure(await off.call('open.jumpToSession', ['pid'])).detail, '未找到进程 4321 所属应用');
  assert.equal(failure(await off.call('open.jumpToSession', ['app'])).detail, 'com.example.ide 未运行');
  const gone = setup({ helper: new FakeHelper({ 'apps.activate': err('process_gone') }), sessions });
  assert.equal(failure(await gone.call('open.jumpToSession', ['pid'])).detail, '未找到进程 4321 所属应用');
  assert.equal(failure(await off.call('open.jumpToSession', ['nope'])).detail, '未找到该会话');
  assert.equal(failure(await setup({ sessionsStatus: 500 }).call('open.jumpToSession', ['pid'])).detail, '后台服务未响应，暂时无法跳转，请检查后台状态后重试');
  assert.deepEqual(failure(await off.call('open.jumpToSession', [''])), { code: 'invalid_args', detail: 'session id' });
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

test('open.jumpToSession fails with the reason when the helper is not there', async () => {
  const sessions = [session('pid', { kind: 'unknown', pid: 4321 })];
  for (const helper of [exited, null]) {
    const e = failure(await setup({ helper, sessions }).call('open.jumpToSession', ['pid']));
    assert.equal(e.code, 'failed');
    assert.match(e.detail, /系统助手/);
  }
});

test('open.jumpToSession switches tmux to the pane and activates the outer terminal of its latest client', async () => {
  const sessions = [session('t', { kind: 'tmux', tmux_socket: '/tmp/tmux-501/default', tmux_pane: '%3', pid: 1 })];
  const helper = new FakeHelper({ 'apps.activate': ok({ activated: true, pid: 70 }) });
  const { calls, call } = setup({ helper, sessions, executables: ['/usr/local/bin/tmux'],
    run: async (_file, args) => ({ ok: true, stdout: args[2] === 'list-clients' ? '/dev/ttys001 777 100\n/dev/ttys002 778 200\n' : '' }) });
  assert.equal(value(await call('open.jumpToSession', ['t'])), null);
  assert.deepEqual(calls.filter((c) => c.startsWith('run')), [
    'run /usr/local/bin/tmux -S /tmp/tmux-501/default list-clients -F #{client_tty} #{client_pid} #{client_activity}',
    'run /usr/local/bin/tmux -S /tmp/tmux-501/default switch-client -c /dev/ttys002 -t %3']);
  assert.deepEqual(helper.requests, [['apps.activate', { pid: 778, ancestors: true }]]);
  const none = setup({ helper, sessions });
  assert.equal(failure(await none.call('open.jumpToSession', ['t'])).detail, '未找到 tmux');
});

test('open.jumpToSession opens a Claude Desktop session by its local id, else activates Desktop', async () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  try {
    const dir = join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', 'a', 'b');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'local_ab-1.json'), JSON.stringify({ cliSessionId: 'other', priorCliSessionIds: ['cli-1'] }));
    const sessions = [session('claude:cli-1', { kind: 'desktop' }), session('claude:cli-2', { kind: 'desktop' })];
    const helper = new FakeHelper({ 'apps.activate': ok({ activated: true, pid: 5 }) });
    const { calls, call } = setup({ helper, sessions });
    assert.equal(value(await call('open.jumpToSession', ['claude:cli-1'])), null);
    assert.deepEqual(calls.filter((c) => c.startsWith('openExternal')), ['openExternal claude://code/continue?session=local_ab-1']);
    assert.equal(failure(await call('open.jumpToSession', ['claude:cli-2'])).detail, 'Desktop 中未找到该会话，已激活 Desktop');
    assert.deepEqual(helper.requests, [['apps.activate', { app_id: 'com.anthropic.claudefordesktop' }]]);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  }
});

test('open.jumpToSession on Windows reads Claude Desktop\'s sessions under APPDATA and activates claude.exe', async () => {
  const appData = mkdtempSync(join(tmpdir(), 'appdata-'));
  const saved = process.env.APPDATA;
  process.env.APPDATA = appData;
  try {
    const dir = join(appData, 'Claude', 'claude-code-sessions', 'a', 'b');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'local_w-1.json'), JSON.stringify({ cliSessionId: 'cli-1' }));
    const sessions = [session('claude:cli-1', { kind: 'desktop' }), session('claude:cli-2', { kind: 'desktop' })];
    const helper = new FakeHelper({ 'apps.running': ok({ apps: [{ pid: 30, name: 'Claude', app_id: 'claude.exe', path: 'C:\\x\\claude.exe' }] }),
      'apps.activate': ok({ activated: true, pid: 30 }) });
    const { calls, call } = setup({ helper, sessions, platform: 'windows' });
    assert.equal(value(await call('open.jumpToSession', ['claude:cli-1'])), null);
    assert.deepEqual(calls.filter((c) => c.startsWith('openExternal')), ['openExternal claude://code/continue?session=local_w-1']);
    assert.equal(failure(await call('open.jumpToSession', ['claude:cli-2'])).detail, 'Desktop 中未找到该会话，已激活 Desktop');
    assert.deepEqual(helper.requests, [['apps.running', { regular_only: true }], ['apps.activate', { pid: 30 }]]);
  } finally {
    if (saved === undefined) delete process.env.APPDATA; else process.env.APPDATA = saved;
    rmSync(appData, { recursive: true, force: true });
  }
});

test('on Windows the apps a session runs in are their exe names and install folders', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local', ProgramFiles: 'C:\\Program Files' };
  assert.deepEqual(windowsApp('com.microsoft.VSCode', env), { name: 'VS Code', exes: ['code.exe'],
    dirs: ['C:\\Users\\x\\AppData\\Local\\Programs\\Microsoft VS Code', 'C:\\Program Files\\Microsoft VS Code'] });
  assert.deepEqual(windowsApp('com.todesktop.230313mzl4w4u92', env)?.exes, ['cursor.exe']);
  assert.deepEqual(windowsApp('com.anthropic.claudefordesktop', env),
    { name: 'Claude Desktop', exes: ['claude.exe'], dirs: ['C:\\Users\\x\\AppData\\Local\\AnthropicClaude'] });
  const idea = windowsApp('com.jetbrains.intellij', env);
  assert.ok(idea?.exes.includes('idea64.exe') && idea.exes.includes('pycharm64.exe'));
  assert.deepEqual(idea?.dirs, ['C:\\Program Files\\JetBrains', 'C:\\Users\\x\\AppData\\Local\\Programs']);
  assert.deepEqual(windowsApp('Microsoft.WindowsTerminal', env)?.exes, ['windowsterminal.exe']);
  assert.equal(windowsApp('com.example.ide', env), null);
});

test('open.jumpToSession on Windows activates a running app found by exe name or install folder, a pid by its console\'s window', async () => {
  const sessions = [session('code', { kind: 'unknown', bundle_id: 'com.microsoft.VSCode' }), session('idea', { kind: 'unknown', bundle_id: 'com.jetbrains.pycharm' }),
    session('pid', { kind: 'unknown', pid: 4321 }), session('other', { kind: 'unknown', bundle_id: 'notepad.exe' })];
  const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
  const running = ok({ apps: [{ pid: 7, name: 'Explorer', app_id: 'explorer.exe', path: 'C:\\Windows\\explorer.exe' },
    { pid: 8, name: 'Visual Studio Code', app_id: 'code.exe', path: 'D:\\Tools\\VS Code\\Code.exe' },
    { pid: 9, name: 'PyCharm', app_id: 'pycharm.exe', path: `${pf}\\JetBrains\\PyCharm 2026.2\\bin\\pycharm.exe` }] });
  const helper = new FakeHelper({ 'apps.running': running, 'apps.activate': ok({ activated: true, pid: 1 }),
    'console.focus': ok({ window: 'app', pid: 1, activated: true, tab_selected: null }) });
  const { call } = setup({ helper, sessions, platform: 'windows' });
  for (const id of ['code', 'idea', 'pid', 'other']) assert.equal(value(await call('open.jumpToSession', [id])), null, id);
  assert.deepEqual(helper.requests, [['apps.running', { regular_only: true }], ['apps.activate', { pid: 8 }],
    ['apps.running', { regular_only: true }], ['apps.activate', { pid: 9 }], ['console.focus', { pid: 4321 }],
    ['apps.activate', { app_id: 'notepad.exe' }]]);
  const none = setup({ helper: new FakeHelper({ 'apps.running': ok({ apps: [] }) }), sessions, platform: 'windows' });
  assert.equal(failure(await none.call('open.jumpToSession', ['code'])).detail, 'VS Code 未运行');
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
  const text = async (reply: HelperReply) =>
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

test('open.jumpToSession on Windows skips the macOS-only plans of a WezTerm, kitty, tmux or Terminal session and focuses its pid\'s console', async () => {
  const sessions = [session('wezterm', { kind: 'terminal', wezterm_pane: '3', pid: 61 }),
    session('kitty', { kind: 'terminal', kitty_listen_on: 'unix:/k', kitty_window_id: '2', pid: 62 }),
    session('tmux', { kind: 'tmux', tmux_socket: '/tmp/tmux-1/default', tmux_pane: '%1', pid: 63 }),
    session('terminal', { kind: 'terminal', term_program: 'Apple_Terminal', tty: '/dev/ttys001', pid: 64 })];
  const helper = new FakeHelper({ 'console.focus': ok({ window: 'terminal', pid: 900, activated: true, tab_selected: true }) });
  const { calls, call } = setup({ helper, sessions, platform: 'windows', executables: ['/opt/homebrew/bin/wezterm'] });
  for (const id of ['wezterm', 'kitty', 'tmux', 'terminal']) assert.equal(value(await call('open.jumpToSession', [id])), null, id);
  assert.deepEqual(helper.requests, [61, 62, 63, 64].map((pid) => ['console.focus', { pid }]));
  assert.deepEqual(calls.filter((c) => c.startsWith('run')), []);
});

test('desktopLocalId reads only <root>/*/*/local_*.json records that list the CLI session', () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-'));
  try {
    mkdirSync(join(root, 'a', 'b'), { recursive: true });
    writeFileSync(join(root, 'a', 'b', 'local_x.json'), JSON.stringify({ cliSessionId: 'c1' }));
    writeFileSync(join(root, 'a', 'b', 'local_bad id.json'), JSON.stringify({ cliSessionId: 'c2' }));
    writeFileSync(join(root, 'a', 'local_y.json'), JSON.stringify({ cliSessionId: 'c3' }));
    assert.equal(desktopLocalId('c1', root), 'local_x');
    assert.equal(desktopLocalId('c2', root), null);
    assert.equal(desktopLocalId('c3', root), null);
    assert.equal(desktopLocalId('c1', join(root, 'missing')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test('open.runInTerminal waits for osascript without the jumps\' 5 s limit: an Automation prompt or a Terminal launch takes as long as it takes', async () => {
  const limits: (number | null | undefined)[] = [];
  const { call } = setup({ run: async (_file, _args, limit) => { limits.push(limit); return { ok: true, stdout: '' }; } });
  assert.equal(value(await call('open.runInTerminal', ['ls'])), null);
  assert.deepEqual(limits, [null]);
});

test('systemCommands.run kills at its limit, and with none waits', { skip: process.platform === 'win32' ? 'runs /bin/sh' : false }, async () => {
  assert.deepEqual(await systemCommands.run('/bin/sh', ['-c', 'sleep 10'], 100), { ok: false, message: '超时' });
  assert.deepEqual(await systemCommands.run('/bin/sh', ['-c', 'sleep 0.2; echo up'], null), { ok: true, stdout: 'up\n' });
});

test('open.runInTerminal says what Terminal refused', async () => {
  const refused = setup({ run: async () => ({ ok: false, message: '0:50: execution error: Not authorized to send Apple events to Terminal. (-1743)' }) });
  assert.deepEqual(failure(await refused.call('open.runInTerminal', ['ls'])),
    { code: 'failed', detail: '请在系统设置中允许 Agentic Complex 控制终端' });
  const other = setup({ run: async () => ({ ok: false, message: '0:10: execution error: Terminal got an error. (-1728)' }) });
  assert.deepEqual(failure(await other.call('open.runInTerminal', ['ls'])), { code: 'failed', detail: 'Terminal 出错：-1728' });
  const odd = setup({ run: async () => ({ ok: false, message: '无法启动 /usr/bin/osascript' }) });
  assert.deepEqual(failure(await odd.call('open.runInTerminal', ['ls'])), { code: 'failed', detail: 'Terminal 出错：unknown' });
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

test('Windows Terminal is looked for as wt.exe in each PATH directory, then among the App Execution Aliases', () => {
  assert.deepEqual(windowsTerminalPaths({ PATH: 'C:\\Tools;;"D:\\My Apps"', LOCALAPPDATA: 'C:\\Users\\张 三\\AppData\\Local' }),
    ['C:\\Tools\\wt.exe', 'D:\\My Apps\\wt.exe', 'C:\\Users\\张 三\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe']);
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

test('jumpPlan picks the most precise way the platform carries out', () => {
  const plan = (origin: Record<string, unknown> | null, extra: Record<string, unknown> = {}, platform: 'mac' | 'windows' = 'mac') =>
    jumpPlan(parseSessions({ sessions: [session('claude:x1', origin, extra)] })[0]!, jumpKinds(platform));
  assert.deepEqual(plan({ kind: 'terminal', entrypoint: 'claude-desktop', tmux_socket: 's', tmux_pane: 'p' }), { kind: 'desktop', cliSessionId: 'x1' });
  assert.deepEqual(plan({ kind: 'tmux', tmux_socket: 's', tmux_pane: 'p', wezterm_pane: '1' }), { kind: 'tmux', socket: 's', pane: 'p' });
  assert.deepEqual(plan({ kind: 'terminal', wezterm_pane: '1', kitty_listen_on: 'l', kitty_window_id: '2' }), { kind: 'wezterm', pane: '1' });
  assert.deepEqual(plan({ kind: 'terminal', kitty_listen_on: 'l', kitty_window_id: '2' }), { kind: 'kitty', listenOn: 'l', windowId: '2' });
  assert.deepEqual(plan({ kind: 'terminal', term_program: 'iTerm.app', tty: '/dev/t' }), { kind: 'iTermTTY', tty: '/dev/t' });
  assert.deepEqual(plan({ kind: 'terminal', term_program: 'ghostty' }, { cwd: '/w' }), { kind: 'ghostty', cwd: '/w' });
  assert.deepEqual(plan({ kind: 'terminal', term_program: 'ghostty', bundle_id: 'b' }), { kind: 'activateBundle', bundleId: 'b' });
  assert.deepEqual(plan({ kind: 'terminal', pid: 2 ** 31 }), null);
  assert.equal(plan(null), null);
  assert.equal(plan({ kind: 'terminal', pid: 3 }, { own: true }), null);
  // Windows has none of the terminals' plans: the session's app, else its pid.
  assert.deepEqual(plan({ kind: 'terminal', wezterm_pane: '1', pid: 5 }, {}, 'windows'), { kind: 'activatePid', pid: 5 });
  assert.deepEqual(plan({ kind: 'tmux', tmux_socket: 's', tmux_pane: 'p', bundle_id: 'b', pid: 5 }, {}, 'windows'), { kind: 'activateBundle', bundleId: 'b' });
  assert.deepEqual(plan({ kind: 'desktop', pid: 5 }, {}, 'windows'), { kind: 'desktop', cliSessionId: 'x1' });
  assert.equal(plan({ kind: 'terminal', term_program: 'iTerm.app', tty: '/dev/t' }, {}, 'windows'), null);
  assert.throws(() => parseSessions({ sessions: [{ session_id: 1 }] }));
});
