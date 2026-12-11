// `open.*`: URLs, artifacts and Finder; jumping to a session
// through the platform helper; running a confirmed command in Terminal (Windows: Windows Terminal or cmd.exe).
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { jumpPlan, parseSessions, type SessionInfo } from '../../common/session-jump.ts';
import { localPath, windowsTerminalLaunch, windowsTerminalPaths } from '../platform/index.ts';
import { appleScriptError, jumpKinds, runInTerminalScript } from '../platform/jump.ts';
import type { Ops, OpsContext } from './context.ts';
import { jump, JUMPED, systemCommands } from './jump.ts';

const ARTIFACT_EXTENSIONS = new Set([
  '.md', '.txt', '.csv', '.json', '.pdf', '.html', '.png', '.jpg', '.svg', '.log', '.yaml', '.yml',
]);

/** An absolute deliverable (see ARTIFACT_EXTENSIONS) that is a regular, non-executable file
 *  reached without a trailing symlink on the file itself. Asynchronous, as a UNC path can wait on the network. */
async function existingArtifact(path: string): Promise<string | null> {
  if (!localPath(path) || !ARTIFACT_EXTENSIONS.has(extname(path).toLowerCase())) return null;
  try {
    const real = await realpath(path);
    if (real !== join(await realpath(dirname(path)), basename(path))) return null;
    const st = await stat(real);
    return st.isFile() && (st.mode & 0o111) === 0 ? real : null;
  } catch {
    return null;
  }
}

const exists = (path: string) => stat(path).then(() => true, () => false);

/** Throws when agentd does not answer 200 with sessions that decode. */
async function sessions(ctx: OpsContext): Promise<SessionInfo[]> {
  if (!ctx.agentd) throw new Error('agentd is unreachable');
  const reply = await ctx.agentd.json('GET', '/sessions');
  if (reply.status !== 200) throw new Error(`GET /sessions status=${reply.status}`);
  return parseSessions(reply.body);
}

/** The sessions page's route, on session `id` when given: a hash route without `#`. */
export function sessionsRoute(id?: string): string {
  return id === undefined ? '/overview?focus=running' : `/overview?sel=${encodeURIComponent(id)}&focus=task-${encodeURIComponent(id)}`;
}

export function openOps(ctx: OpsContext): Ops {
  return {
    'open.url': async ([text]) => {
      let url: URL | null = null;
      if (typeof text === 'string' && new TextEncoder().encode(text).length <= 2048) {
        try {
          url = new URL(text);
        } catch { /* refused below */ }
      }
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.hostname === '') {
        throw new BridgeFailure('invalid_args', 'an http(s) URL');
      }
      await ctx.shell.openExternal(url.href);
      return null;
    },
    'open.artifact': async ([path]) => {
      if (typeof path !== 'string') throw new BridgeFailure('invalid_args', 'path');
      const file = await existingArtifact(path);
      if (file === null || (await ctx.shell.openPath(file)) !== '') {
        throw new BridgeFailure('failed', i18n.t('appMain:open.artifactGone'));
      }
      return null;
    },
    'open.revealInFinder': async ([path]) => {
      if (typeof path !== 'string' || !localPath(path)) throw new BridgeFailure('invalid_args', 'an absolute path');
      if (!(await exists(path))) throw new BridgeFailure('failed', i18n.t('appMain:open.notFound'));
      ctx.shell.showItemInFolder(path);
      return null;
    },
    'open.jumpToSession': async ([id], page) => {
      if (typeof id !== 'string' || id === '' || Buffer.byteLength(id) > 256) throw new BridgeFailure('invalid_args', 'session id');
      let list: SessionInfo[];
      try {
        list = await sessions(ctx);
      } catch {
        throw new Error(i18n.t('appMain:open.backendDown'));
      }
      const session = list.find((s) => s.sessionId === id);
      if (!session) throw new Error(i18n.t('appMain:open.noSession'));
      // An own session opens on the main window's sessions route.
      if (session.own && ctx.surface === 'main') {
        page.pushRoute(sessionsRoute(id));
        return null;
      }
      if (session.own && ctx.openMain) {
        ctx.openMain(sessionsRoute(id));
        return null;
      }
      const plan = jumpPlan(session, jumpKinds(ctx.platform ?? 'mac'));
      if (!plan) throw new Error(i18n.t('appMain:open.noJump'));
      const text = await jump(ctx, plan);
      if (text !== JUMPED) throw new Error(text);
      return null;
    },
    /** The checks, the confirmation, then Terminal through osascript; on Windows a console in the home folder, where
     *  Terminal's new window opens too. */
    'open.runInTerminal': async ([command]) => {
      // Bidi and line-separator marks would make the confirmation show another command than the one run.
      if (typeof command !== 'string' || command === '' || Buffer.byteLength(command) > 4096 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command)) {
        throw new BridgeFailure('invalid_args', 'a one-line command');
      }
      if (!(await ctx.confirm(i18n.t('appMain:open.confirmRun', { command })))) throw new BridgeFailure('declined', 'open.runInTerminal');
      const commands = ctx.commands ?? systemCommands;
      if (ctx.platform === 'windows') {
        const launch = windowsTerminalLaunch(command, homedir(), commands.executable(windowsTerminalPaths(process.env)));
        const result = await commands.run(launch.file, launch.args, null);
        if (result.ok) return null;
        throw new Error(i18n.t('appMain:open.terminalError', { error: result.message }));
      }
      // It may wait on the Automation prompt or on Terminal starting.
      const result = await commands.run('/usr/bin/osascript', ['-e', runInTerminalScript(command)], null);
      if (result.ok) return null;
      const number = appleScriptError(result.message);
      if (number === -1743) throw new Error(i18n.t('appMain:open.terminalAutomation'));
      throw new Error(i18n.t('appMain:open.macTerminalError', { error: String(number ?? 'unknown') }));
    },
  };
}
