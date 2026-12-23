// Carries out a JumpPlan through the platform helper (`apps.running`, `apps.activate`, `console.focus`) and Claude Desktop's
// route; the answer is the jump's text, `JUMPED` on success. On Windows an app is the running process with its exe name or
// under its install folder.
import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { glob, readFile } from 'node:fs/promises';
import { basename, join, win32 } from 'node:path';
import { BridgeFailure } from '../../common/bridge.ts';
import { i18n } from '../../common/i18n.ts';
import type { JumpPlan } from '../../common/session-jump.ts';
import { parseJson } from '../../common/json.ts';
import type { HelperAnswer } from '../../common/push-to-talk.ts';
import { windowsFolders } from '../platform/index.ts';
import { desktopSessionsDir } from '../platform/jump.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import type { OpsContext } from './context.ts';
import type { HelperOp } from '../../common/ops.generated.ts';

export const JUMPED = 'jumped';
const DESKTOP_BUNDLE = 'com.anthropic.claudefordesktop';

/** Unless it exits 0, the first line of stderr or the exit reason. */
type RunResult = { ok: true } | { ok: false; message: string };

/** Programs `open.runInTerminal` runs, without a shell; tests fake them. */
export interface Commands {
  /** The first of `paths` that is an executable file. */
  executable(paths: string[]): string | null;
  /** Waits however long it runs. `window`: a program with a window of its own to show; any other starts hidden, so that no
   *  console flashes. */
  run(file: string, args: string[], window: boolean): Promise<RunResult>;
}

function run(file: string, args: string[], window: boolean): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { windowsHide: !window }, (e, _stdout, stderr) => {
      if (!e) return resolve({ ok: true });
      const message = child.pid === undefined ? i18n.t('appMain:jump.cantStart', { file })
        : stderr.split('\n').find((l) => l !== '') ?? i18n.t('appMain:jump.exitCode', { code: String(e.code) });
      resolve({ ok: false, message });
    });
    child.stdin?.end();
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

/** The reply when it is a result or one of the `allowed` errors; any other error fails the op. */
async function helperReply<K extends HelperOp>(ctx: OpsContext, op: K, params: Record<string, unknown>, allowed: string[] = []): Promise<HelperAnswer<K>> {
  const reply: HelperAnswer<K> = ctx.helper ? await ctx.helper.request(op, params) : { ok: false, error: { code: 'helper_exited', message: 'no helper' } };
  if (reply.ok || allowed.includes(reply.error.code)) return reply;
  ctx.log(`helper ${op} failed code=${reply.error.code} message=${reply.error.message}`);
  throw new BridgeFailure('failed', i18n.t('appMain:jump.helperFailed', { op, code: reply.error.code }));
}

/** `NSRunningApplication.activate()` through the helper; a process that is gone activates nothing. */
async function activate(ctx: OpsContext, params: Record<string, unknown>): Promise<boolean> {
  const r = await helperReply(ctx, 'apps.activate', params, ['process_gone']);
  return r.ok && r.result.activated;
}

/** A Windows app a session runs in: its exe names (lower case, as the helper's `app_id` and `apps.running` paths end) and
 *  the folders it installs in. */
interface WindowsApp { name: string; exes: string[]; dirs: string[] }

const JETBRAINS_EXES = ['idea64.exe', 'pycharm64.exe', 'webstorm64.exe', 'goland64.exe', 'clion64.exe', 'rider64.exe', 'phpstorm64.exe',
  'rubymine64.exe', 'datagrip64.exe', 'rustrover64.exe'];

/** The Windows app for the bundle id agentd records (Claude Desktop's for a desktop session), or Windows Terminal's
 *  package family name; null for any other. */
function windowsApp(bundleId: string): WindowsApp | null {
  const { localAppData: local, programFiles: programs } = windowsFolders(process.env);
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
  const dirs = app.dirs.map((d) => `${d.toLowerCase()}\\`);
  let refused = false;
  const running = await helperReply(ctx, 'apps.running', { regular_only: true });
  for (const a of running.ok ? running.result.apps : []) {
    const path = a.path?.toLowerCase() ?? '';
    if (!app.exes.includes(win32.basename(path)) && !app.exes.includes(String(a.app_id).toLowerCase()) && !dirs.some((d) => path.startsWith(d))) continue;
    const r = await helperReply(ctx, 'apps.activate', { pid: a.pid }, ['process_gone']);
    if (r.ok && r.result.activated) return 'activated';
    if (r.ok && r.result.pid !== null) refused = true;  // it has a window
  }
  return refused ? 'refused' : 'not_running';
}

/** The Desktop `local_…` id whose record lists `cliSessionId`; Desktop's own route takes only ids of this shape. */
async function desktopLocalId(cliSessionId: string, root: string): Promise<string | null> {
  for await (const file of glob('*/*/local_*.json', { cwd: root })) {
    const name = basename(file, '.json');
    if (!/^local_[A-Za-z0-9-]{1,64}$/.test(name)) continue;
    const record = asObject(parseJson(await readFile(join(root, file), 'utf8').catch(() => '')));
    if (record?.cliSessionId === cliSessionId || (Array.isArray(record?.priorCliSessionIds) && record.priorCliSessionIds.includes(cliSessionId))) return name;
  }
  return null;
}

/** The helper's `console.focus`: the window of the console `pid` runs in (Windows Terminal's with its tab selected, a console
 *  window's), else of its nearest ancestor with one (an IDE). */
async function focusConsole(ctx: OpsContext, pid: number): Promise<string> {
  const r = await helperReply(ctx, 'console.focus', { pid }, ['process_gone']);
  if (!r.ok) return i18n.t('appMain:jump.processGone');
  if (r.result.window === null) return i18n.t('appMain:jump.noApp', { pid });
  if (!r.result.activated) return i18n.t('appMain:jump.foregroundRefused');
  return r.result.window === 'terminal' && r.result.tab_selected === false ? i18n.t('appMain:jump.tabNotSelected') : JUMPED;
}

/** The app of `bundleId`: by its id on macOS, among the running processes on Windows. */
async function activateApp(ctx: OpsContext, bundleId: string, name = bundleId): Promise<string> {
  const app = ctx.platform === 'windows' ? windowsApp(bundleId) : null;
  const activated = app ? await activateWindowsApp(ctx, app) : (await activate(ctx, { app_id: bundleId })) ? 'activated' : 'not_running';
  if (activated === 'refused') return i18n.t('appMain:jump.foregroundRefused');
  return activated === 'activated' ? JUMPED : i18n.t('appMain:jump.notRunning', { name: app?.name ?? name });
}

export async function jump(ctx: OpsContext, plan: JumpPlan): Promise<string> {
  switch (plan.kind) {
    case 'desktop': {
      const localId = await desktopLocalId(plan.cliSessionId, desktopSessionsDir(ctx.platform));
      if (localId !== null) {
        try {
          // Undocumented Desktop route found in its app bundle; a later Desktop version may drop it.
          await ctx.shell.openExternal(`claude://code/continue?session=${localId}`);
          return JUMPED;
        } catch { /* activates Desktop below */ }
      }
      const text = await activateApp(ctx, DESKTOP_BUNDLE, 'Claude Desktop');
      return text === JUMPED ? i18n.t('appMain:jump.desktopActivated') : text;
    }
    case 'activateBundle':
      return activateApp(ctx, plan.bundleId);
    case 'activatePid':
      if (ctx.platform === 'windows') return focusConsole(ctx, plan.pid);
      return (await activate(ctx, { pid: plan.pid, ancestors: true })) ? JUMPED : i18n.t('appMain:jump.noApp', { pid: plan.pid });
  }
}
