// Carries out a JumpPlan through the platform helper (`apps.running`, `terminal.focus`, `apps.activate`, `console.focus`),
// the terminals' own command lines and Claude Desktop's route; the answer is the jump's text, `JUMPED` on success. On Windows
// an app is the running process with its exe name or under its install folder.
import { spawn } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { extname, join, win32 } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import type { JumpPlan } from '../../common/session-jump.ts';
import type { HelperAnswer, HelperError } from '../../common/push-to-talk.ts';
import { windowsFolders } from '../platform/index.ts';
import { desktopSessionsDir, jumpActivation } from '../platform/jump.ts';
import type { OpsContext } from './context.ts';
import type { HelperOp } from '../../common/ops.generated.ts';

export const JUMPED = 'jumped';
const DESKTOP_BUNDLE = 'com.anthropic.claudefordesktop';

/** stdout on exit 0, otherwise the first line of stderr or the exit reason. */
export type RunResult = { ok: true; stdout: string } | { ok: false; message: string };

/** Programs the jumps and `open.runInTerminal` run, without a shell; tests fake them. */
export interface Commands {
  /** The first of `paths` that is an executable file. */
  executable(paths: string[]): string | null;
  /** `limit` is in ms, 5 s when absent; null waits however long it runs. `window`: a program with a window of its own to
   *  show; any other starts hidden, so that no console flashes. */
  run(file: string, args: string[], limit?: number | null, window?: boolean): Promise<RunResult>;
}

/** Runs with stdin closed and a limit, then SIGKILL. */
function run(file: string, args: string[], limit: number | null = 5000, window = false): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { windowsHide: !window, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let timedOut = false;
    const timer = limit === null ? undefined : setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, limit);
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => err.push(b));
    child.once('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, message: i18n.t('appMain:jump.cantStart', { file }) });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ ok: false, message: i18n.t('appMain:jump.timedOut') });
      if (code === 0) return resolve({ ok: true, stdout: Buffer.concat(out).toString('utf8') });
      const first = Buffer.concat(err).toString('utf8').split('\n').find((l) => l !== '');
      resolve({ ok: false, message: first ?? i18n.t('appMain:jump.exitCode', { code: String(code) }) });
    });
  });
}

export const systemCommands: Commands = {
  executable: (paths) => paths.find((p) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) ?? null,
  run,
};

/** The helper failed (none runs, it broke, it lacks the op): the op fails with this. */
function helperFailure(op: string, error: HelperError): Error {
  return new Error(i18n.t('appMain:jump.helperFailed', { op, code: error.code }));
}

/** The reply when it is a result or one of the `allowed` errors; any other error throws `helperFailure`. */
async function helperReply<K extends HelperOp>(ctx: OpsContext, op: K, params: Record<string, unknown>): Promise<Extract<HelperAnswer<K>, { ok: true }>>;
async function helperReply<K extends HelperOp>(ctx: OpsContext, op: K, params: Record<string, unknown>, allowed: string[]): Promise<HelperAnswer<K>>;
async function helperReply<K extends HelperOp>(ctx: OpsContext, op: K, params: Record<string, unknown>, allowed: string[] = []): Promise<HelperAnswer<K>> {
  const reply: HelperAnswer<K> = ctx.helper ? await ctx.helper.request(op, params) : { ok: false, error: { code: 'helper_exited', message: 'no helper' } };
  if (reply.ok || allowed.includes(reply.error.code)) return reply;
  ctx.log(`helper ${op} failed code=${reply.error.code} message=${reply.error.message}`);
  throw helperFailure(op, reply.error);
}

/** `NSRunningApplication.activate()` through the helper; a process that is gone activates nothing. */
async function activate(ctx: OpsContext, params: Record<string, unknown>): Promise<boolean> {
  const r = await helperReply(ctx, 'apps.activate', params, ['process_gone']);
  return r.ok && r.result.activated === true;
}

/** A Windows app a session runs in: its exe names (lower case, as the helper's `app_id` and `apps.running` paths end) and
 *  the folders it installs in. */
interface WindowsApp { name: string; exes: string[]; dirs: string[] }

const JETBRAINS_EXES = ['idea64.exe', 'pycharm64.exe', 'webstorm64.exe', 'goland64.exe', 'clion64.exe', 'rider64.exe', 'phpstorm64.exe',
  'rubymine64.exe', 'datagrip64.exe', 'rustrover64.exe'];

/** The Windows app for the bundle id agentd records (Claude Desktop's for a desktop session), or Windows Terminal's
 *  package family name; null for any other. */
function windowsApp(bundleId: string, env: Readonly<Record<string, string | undefined>> = process.env): WindowsApp | null {
  const { localAppData: local, programFiles: programs } = windowsFolders(env);
  if (bundleId.startsWith('com.jetbrains.')) {
    // Toolbox installs each IDE in its own folder under LocalAppData\Programs, beside other apps: there its exe name finds it.
    return { name: 'JetBrains', exes: JETBRAINS_EXES, dirs: [win32.join(programs, 'JetBrains')] };
  }
  switch (bundleId) {
    case 'com.microsoft.VSCode':
      return { name: 'VS Code', exes: ['code.exe'], dirs: [win32.join(local, 'Programs', 'Microsoft VS Code'), win32.join(programs, 'Microsoft VS Code')] };
    case 'com.todesktop.230313mzl4w4u92':
      return { name: 'Cursor', exes: ['cursor.exe'], dirs: [win32.join(local, 'Programs', 'cursor')] };
    case DESKTOP_BUNDLE:
      return { name: 'Claude Desktop', exes: ['claude.exe'], dirs: [win32.join(local, 'AnthropicClaude')] };
    case 'Microsoft.WindowsTerminal':
      // A Store package under WindowsApps, which only its exe name finds.
      return { name: 'Windows Terminal', exes: ['windowsterminal.exe'], dirs: [] };
    default:
      return null;
  }
}

/** Activates the first running process of `app` that has a window; `refused` when Windows kept each one behind the window
 *  in front. */
async function activateWindowsApp(ctx: OpsContext, app: WindowsApp): Promise<'activated' | 'refused' | 'not_running'> {
  const running = (await helperReply(ctx, 'apps.running', { regular_only: true })).result;
  const apps = Array.isArray(running.apps) ? running.apps as { pid?: unknown; app_id?: unknown; path?: unknown }[] : [];
  const dirs = app.dirs.map((d) => `${d.toLowerCase()}\\`);
  let refused = false;
  for (const a of apps) {
    const path = typeof a.path === 'string' ? a.path.toLowerCase() : '';
    const ours = app.exes.includes(win32.basename(path)) || app.exes.includes(String(a.app_id).toLowerCase()) || dirs.some((d) => path.startsWith(d));
    if (!ours || typeof a.pid !== 'number') continue;
    const r = await helperReply(ctx, 'apps.activate', { pid: a.pid }, ['process_gone']);
    if (r.ok && r.result.activated === true) return 'activated';
    if (r.ok && typeof r.result.pid === 'number') refused = true;  // it has a window
  }
  return refused ? 'refused' : 'not_running';
}

/** Desktop's own route only accepts ids of this shape. */
const isDesktopLocalId = (name: string) => /^local_[A-Za-z0-9-]{1,64}$/.test(name);

/** The Desktop `local_…` id whose record lists `cliSessionId`, reading only `root/*\/*\/local_*.json`. */
function desktopLocalId(cliSessionId: string, root: string): string | null {
  const list = (dir: string) => {
    try {
      return readdirSync(dir).map((name) => join(dir, name));
    } catch {
      return [];
    }
  };
  for (const first of list(root)) {
    for (const second of list(first)) {
      for (const file of list(second)) {
        if (extname(file) !== '.json') continue;
        const name = file.slice(second.length + 1, -'.json'.length);
        if (!isDesktopLocalId(name)) continue;
        let record: { cliSessionId?: unknown; priorCliSessionIds?: unknown };
        try {
          record = JSON.parse(readFileSync(file, 'utf8')) as typeof record;
        } catch {
          continue;
        }
        if (record.cliSessionId === cliSessionId || (Array.isArray(record.priorCliSessionIds) && record.priorCliSessionIds.includes(cliSessionId))) {
          return name;
        }
      }
    }
  }
  return null;
}

/** Switches the most recently active client to `pane`; its pid, or why not. */
async function switchTmux(commands: Commands, socket: string, pane: string): Promise<{ pid: number } | { text: string }> {
  const tmux = commands.executable(['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']);
  if (tmux === null) return { text: i18n.t('appMain:jump.noTmux') };
  const listed = await commands.run(tmux, ['-S', socket, 'list-clients', '-F', '#{client_tty} #{client_pid} #{client_activity}']);
  if (!listed.ok) return { text: i18n.t('appMain:jump.tmuxError', { error: listed.message }) };
  let client: { tty: string; pid: number; activity: number } | null = null;
  for (const line of listed.stdout.split('\n')) {
    const parts = line.split(' ').filter((p) => p !== '');
    if (parts.length !== 3 || !/^-?\d+$/.test(parts[1]!) || !/^-?\d+$/.test(parts[2]!)) continue;
    const c = { tty: parts[0]!, pid: Number(parts[1]), activity: Number(parts[2]) };
    if (client === null || client.activity < c.activity) client = c;
  }
  if (client === null) return { text: i18n.t('appMain:jump.tmuxNoClient') };
  const switched = await commands.run(tmux, ['-S', socket, 'switch-client', '-c', client.tty, '-t', pane]);
  if (!switched.ok) return { text: i18n.t('appMain:jump.tmuxSwitchFailed', { error: switched.message }) };
  return { pid: client.pid };
}

async function runThenActivate(ctx: OpsContext, commands: Commands, name: string, candidates: string[], args: string[], bundleId: string):
  Promise<string> {
  const path = commands.executable(candidates);
  const result: RunResult = path === null ? { ok: false, message: i18n.t('appMain:jump.noCli', { name }) } : await commands.run(path, args);
  if (!result.ok) return i18n.t('appMain:jump.switchFailed', { name, error: result.message });
  return (await activate(ctx, { app_id: bundleId })) ? JUMPED : i18n.t('appMain:jump.notActivated', { name });
}

/** Only to a running app (an Apple event would launch it), then the helper's `terminal.focus`. */
async function focusTerminal(ctx: OpsContext, name: string, bundleId: string, params: Record<string, unknown>): Promise<string> {
  const running = (await helperReply(ctx, 'apps.running', {})).result;
  const apps = Array.isArray(running.apps) ? running.apps as { app_id?: unknown }[] : [];
  if (!apps.some((a) => a.app_id === bundleId)) return i18n.t('appMain:jump.notRunning', { name });
  const r = await helperReply(ctx, 'terminal.focus', params, ['automation_denied', 'not_found', 'script_failed']);
  if (!r.ok && r.error.code === 'automation_denied') return i18n.t('appMain:jump.automation', { name });
  if (!r.ok && r.error.code === 'script_failed') return i18n.t('appMain:jump.appError', { name, error: r.error.message });
  return r.ok && r.result.focused === true ? JUMPED : i18n.t('appMain:jump.sessionNotFoundIn', { name });
}

/** The helper's `console.focus`: the window of the console `pid` runs in (Windows Terminal's with its tab selected, a console
 *  window's), else of its nearest ancestor with one (an IDE). */
async function focusConsole(ctx: OpsContext, pid: number): Promise<string> {
  const r = await helperReply(ctx, 'console.focus', { pid }, ['process_gone']);
  if (!r.ok) return i18n.t('appMain:jump.processGone');
  if (r.result.window === null || r.result.window === undefined) return i18n.t('appMain:jump.noApp', { pid });
  if (r.result.activated !== true) return i18n.t('appMain:jump.foregroundRefused');
  return r.result.window === 'terminal' && r.result.tab_selected === false ? i18n.t('appMain:jump.tabNotSelected') : JUMPED;
}

export async function jump(ctx: OpsContext, plan: JumpPlan): Promise<string> {
  const commands = ctx.commands ?? systemCommands;
  const platform = ctx.platform;
  const activation = jumpActivation(platform);
  switch (plan.kind) {
    case 'desktop': {
      const localId = desktopLocalId(plan.cliSessionId, desktopSessionsDir(platform));
      if (localId !== null) {
        try {
          // Undocumented Desktop route found in its app bundle; a later Desktop version may drop it.
          await ctx.shell.openExternal(`claude://code/continue?session=${localId}`);
          return JUMPED;
        } catch { /* activates Desktop below */ }
      }
      const activated = activation.app === 'process' ? await activateWindowsApp(ctx, windowsApp(DESKTOP_BUNDLE)!) : await activate(ctx, { app_id: DESKTOP_BUNDLE });
      if (activated === 'refused') return i18n.t('appMain:jump.foregroundRefused');
      return activated === true || activated === 'activated' ? i18n.t('appMain:jump.desktopActivated') : i18n.t('appMain:jump.notRunning', { name: 'Claude Desktop' });
    }
    case 'tmux': {
      const r = await switchTmux(commands, plan.socket, plan.pane);
      if ('text' in r) return r.text;
      return (await activate(ctx, { pid: r.pid, ancestors: true })) ? JUMPED : i18n.t('appMain:jump.tmuxNoTerminal');
    }
    case 'wezterm':
      return runThenActivate(ctx, commands, 'WezTerm', ['/Applications/WezTerm.app/Contents/MacOS/wezterm', '/opt/homebrew/bin/wezterm'],
        ['cli', 'activate-pane', '--pane-id', plan.pane], 'com.github.wez.wezterm');
    case 'kitty':
      return runThenActivate(ctx, commands, 'kitty', ['/Applications/kitty.app/Contents/MacOS/kitten', '/opt/homebrew/bin/kitten'],
        ['@', '--to', plan.listenOn, 'focus-window', '--match', `id:${plan.windowId}`], 'net.kovidgoyal.kitty');
    case 'terminalTTY':
      return focusTerminal(ctx, 'Terminal', 'com.apple.Terminal', { app: 'terminal', tty: plan.tty });
    case 'iTermTTY':
      return focusTerminal(ctx, 'iTerm', 'com.googlecode.iterm2', { app: 'iterm', tty: plan.tty });
    case 'ghostty':
      return focusTerminal(ctx, 'Ghostty', 'com.mitchellh.ghostty', { app: 'ghostty', cwd: plan.cwd });
    case 'activateBundle': {
      const app = activation.app === 'process' ? windowsApp(plan.bundleId) : null;
      if (app !== null) {
        const activated = await activateWindowsApp(ctx, app);
        if (activated === 'refused') return i18n.t('appMain:jump.foregroundRefused');
        return activated === 'activated' ? JUMPED : i18n.t('appMain:jump.notRunning', { name: app.name });
      }
      return (await activate(ctx, { app_id: plan.bundleId })) ? JUMPED : i18n.t('appMain:jump.notRunning', { name: plan.bundleId });
    }
    case 'activatePid':
      if (activation.pid === 'console') return focusConsole(ctx, plan.pid);
      return (await activate(ctx, { pid: plan.pid, ancestors: true })) ? JUMPED : i18n.t('appMain:jump.noApp', { pid: plan.pid });
  }
}
