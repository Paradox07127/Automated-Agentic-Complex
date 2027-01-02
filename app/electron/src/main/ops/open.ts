// `open.*`: URLs, artifacts and Finder; jumping to a session
// through the platform helper; running a confirmed command in Terminal (Windows: Windows Terminal or cmd.exe).
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { jumpPlan, type SessionInfo } from '../../common/session-jump.ts';
import { sessionsRoute } from '../../common/stack-cards.ts';
import { localPath, terminalLaunch } from '../platform/index.ts';
import { appleScriptError } from '../platform/jump.ts';
import type { PageOps, OpsContext } from './context.ts';
import { jump, systemCommands } from './jump.ts';

// What opens in a viewer or an editor on both systems; opening a script would run it on Windows.
const DOCUMENTS = new Set([
  '.md', '.txt', '.csv', '.tsv', '.json', '.pdf', '.html', '.log', '.yaml', '.yml', '.rtf', '.ics',
  '.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.svg', '.mp3', '.wav', '.m4a', '.mp4', '.mov',
]);

/** An absolute path to a regular file, reached without a symlink in the file's own place, and whether it is a document. */
async function existingArtifact(path: string): Promise<{ file: string; document: boolean } | null> {
  if (!localPath(path)) return null;
  try {
    const real = await realpath(path);
    if (!localPath(real)) return null;
    if (real !== join(await realpath(dirname(path)), basename(path))) return null;
    const st = await stat(real);
    return st.isFile() ? { file: real, document: DOCUMENTS.has(extname(real).toLowerCase()) && (st.mode & 0o111) === 0 } : null;
  } catch {
    return null;
  }
}

export function openOps(ctx: OpsContext): PageOps {
  return {
    'open.url': async ([text]) => {
      const url = URL.parse(String(text));
      if (!url || !['http:', 'https:'].includes(url.protocol)) throw new BridgeFailure('invalid_args', 'an http(s) URL');
      await ctx.shell.openExternal(url.href);
      return null;
    },
    'open.artifact': async ([path]) => {
      if (typeof path !== 'string') throw new BridgeFailure('invalid_args', 'path');
      const found = await existingArtifact(path);
      if (found === null) throw new BridgeFailure('failed', i18n.t('appMain:open.artifactGone'));
      if (found.document && (await ctx.shell.openPath(found.file)) === '') return 'opened';
      ctx.shell.showItemInFolder(found.file);
      return 'shown';
    },
    'open.revealInFinder': async ([path]) => {
      if (typeof path !== 'string' || !localPath(path)) throw new BridgeFailure('invalid_args', 'an absolute path');
      if (!(await stat(path).then(() => true, () => false))) throw new BridgeFailure('failed', i18n.t('appMain:open.notFound'));
      ctx.shell.showItemInFolder(path);
      return null;
    },
    'open.jumpToSession': async ([id], page) => {
      const reply = await ctx.agentd.json('GET', '/sessions').catch(() => null);
      if (reply?.status !== 200) throw new BridgeFailure('failed', i18n.t('appMain:open.backendDown'));
      const session = (reply.body!.sessions as SessionInfo[]).find((s) => s.session_id === id);
      if (!session) throw new BridgeFailure('failed', i18n.t('appMain:open.noSession'));
      if (session.own) {
        if (ctx.surface === 'main') page.pushRoute(sessionsRoute(session.session_id));
        else ctx.openMain(sessionsRoute(session.session_id));
        return null;
      }
      const plan = jumpPlan(session);
      if (!plan) throw new BridgeFailure('failed', i18n.t('appMain:open.noJump'));
      const outcome = await jump(ctx, plan);
      if (outcome.kind === 'failed') throw new BridgeFailure('failed', outcome.text);
      return outcome.kind === 'activated' ? outcome.text : null;
    },
    'open.runInTerminal': async ([command]) => {
      // Bidi and line-separator marks would make the confirmation show another command than the one run.
      if (typeof command !== 'string' || command === '' || Buffer.byteLength(command) > 4096 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command)) {
        throw new BridgeFailure('invalid_args', 'a one-line command');
      }
      if (!(await ctx.confirm(i18n.t('appMain:open.confirmRun', { command })))) throw new BridgeFailure('declined', 'open.runInTerminal');
      const commands = ctx.commands ?? systemCommands;
      const launch = terminalLaunch(command, (paths) => commands.executable(paths), ctx.platform);
      // It may wait on the Automation prompt or on Terminal starting.
      const result = await commands.run(launch.file, launch.args, launch.window);
      if (result.ok) return null;
      if (!launch.appleScript) throw new BridgeFailure('failed', i18n.t('appMain:open.terminalError', { error: result.message }));
      const number = appleScriptError(result.message);
      if (number === -1743) throw new BridgeFailure('failed', i18n.t('appMain:open.terminalAutomation'));
      throw new BridgeFailure('failed', i18n.t('appMain:open.macTerminalError', { error: String(number ?? 'unknown') }));
    },
  };
}
