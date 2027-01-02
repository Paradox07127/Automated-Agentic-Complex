// Carries out a JumpPlan through the platform helper (`apps.running`, `apps.activate`, `console.focus`) and Claude Desktop's
// route; `activated` means the app came forward without selecting the session.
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
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import type { OpsContext } from './context.ts';
import type { HelperOp } from '../../common/ops.generated.ts';

export type JumpOutcome =
  | { kind: 'jumped' }
  | { kind: 'activated'; text: string }
  | { kind: 'failed'; text: string };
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
  const reply: HelperAnswer<K> = await ctx.helper.request(op, params);
  if (reply.ok || allowed.includes(reply.error.code)) return reply;
  ctx.log(`helper ${op} failed code=${reply.error.code} message=${reply.error.message}`);
  throw new BridgeFailure('failed', i18n.t('appMain:jump.helperFailed', { op, code: reply.error.code }));
}

/** `NSRunningApplication.activate()` through the helper; a process that is gone activates nothing. */
async function activate(ctx: OpsContext, params: Record<string, unknown>): Promise<boolean> {
  const r = await helperReply(ctx, 'apps.activate', params, ['process_gone']);
  return r.ok && r.result.activated;
}

/** Activates the first running Claude Desktop on Windows that has a window, known by its exe name or its install folder;
 *  `refused` when Windows kept each one behind the window in front. */
async function activateWindowsDesktop(ctx: OpsContext): Promise<'activated' | 'refused' | 'not_running'> {
  const dir = `${win32.join(windowsFolders(process.env).localAppData, 'AnthropicClaude').toLowerCase()}\\`;
  let refused = false;
  const running = await helperReply(ctx, 'apps.running', { regular_only: true });
  for (const a of running.ok ? running.result.apps : []) {
    const path = a.path?.toLowerCase() ?? '';
    if (win32.basename(path) !== 'claude.exe' && String(a.app_id).toLowerCase() !== 'claude.exe' && !path.startsWith(dir)) continue;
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
async function focusConsole(ctx: OpsContext, pid: number): Promise<JumpOutcome> {
  const r = await helperReply(ctx, 'console.focus', { pid }, ['process_gone']);
  if (!r.ok) return { kind: 'failed', text: i18n.t('appMain:jump.processGone') };
  if (r.result.window === null) return { kind: 'failed', text: i18n.t('appMain:jump.noApp', { pid }) };
  if (!r.result.activated) return { kind: 'failed', text: i18n.t('appMain:jump.foregroundRefused') };
  return r.result.window === 'terminal' && r.result.tab_selected === false
    ? { kind: 'activated', text: i18n.t('appMain:jump.tabNotSelected') }
    : { kind: 'jumped' };
}

/** The macOS app of `bundleId`. */
const activateApp = async (ctx: OpsContext, bundleId: string, name = bundleId): Promise<JumpOutcome> =>
  (await activate(ctx, { app_id: bundleId })) ? { kind: 'jumped' } : { kind: 'failed', text: i18n.t('appMain:jump.notRunning', { name }) };

async function activateDesktop(ctx: OpsContext): Promise<JumpOutcome> {
  if (ctx.platform !== 'windows') return activateApp(ctx, DESKTOP_BUNDLE, 'Claude Desktop');
  const activated = await activateWindowsDesktop(ctx);
  if (activated === 'refused') return { kind: 'failed', text: i18n.t('appMain:jump.foregroundRefused') };
  return activated === 'activated' ? { kind: 'jumped' } : { kind: 'failed', text: i18n.t('appMain:jump.notRunning', { name: 'Claude Desktop' }) };
}

export async function jump(ctx: OpsContext, plan: JumpPlan): Promise<JumpOutcome> {
  switch (plan.kind) {
    case 'desktop': {
      const localId = await desktopLocalId(plan.cliSessionId, desktopSessionsDir(ctx.platform));
      if (localId !== null) {
        try {
          // Undocumented Desktop route found in its app bundle; a later Desktop version may drop it.
          await ctx.shell.openExternal(`claude://code/continue?session=${localId}`);
          return { kind: 'jumped' };
        } catch (e) {
          ctx.log(`jump to a Claude Desktop session: ${errorText(e)}`);
        }
      }
      const outcome = await activateDesktop(ctx);
      return outcome.kind === 'jumped' ? { kind: 'activated', text: i18n.t('appMain:jump.desktopActivated') } : outcome;
    }
    case 'activateBundle':
      return activateApp(ctx, plan.bundleId);
    case 'activatePid':
      if (ctx.platform === 'windows') return focusConsole(ctx, plan.pid);
      return (await activate(ctx, { pid: plan.pid, ancestors: true })) ? { kind: 'jumped' } : { kind: 'failed', text: i18n.t('appMain:jump.noApp', { pid: plan.pid }) };
  }
}
