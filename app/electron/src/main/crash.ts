// What is left when the shell or one of its Chromium processes dies: a dump on this machine and a line in error.jsonl.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { App, CrashReporter } from 'electron';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { isObject, parseJson } from '../common/json.ts';
import { endedWithSession } from '../common/report.ts';
import { appendLog, recordError, sessionEnding } from './log.ts';
import { dumpCrash } from './native-crash.ts';
import { faultOf } from '../../../../protocol/errors/fault.ts';

const KEPT_DUMPS = 3;
/** Chromium's services a report names (common/report.ts). */
const SERVICES = ['network', 'audio', 'video_capture'];

const partOf = (type: string, service = ''): string => {
  if (type === 'GPU') return 'process.gpu';
  const name = SERVICES.find((s) => service.startsWith(`${s}.`));
  return name !== undefined ? `process.${name}` : type === 'Utility' ? 'process.utility' : 'process.other';
};

const crashDir = (supportDir: string) => join(supportDir, 'logs', 'crashes');

/** The shell's dumps, the newest first. They hold parts of its memory: only their names leave this machine. */
export function crashDumps(supportDir: string, strict = false): string[] {
  const dir = crashDir(supportDir);
  let files: string[];
  try {
    files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.dmp')).map((entry) => join(entry.parentPath, entry.name));
  } catch (e) {
    if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return [];
  }
  const at = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return files.sort((a, b) => at(b) - at(a));
}

/** Records the crash of the main process that ended the run before, which nothing could record then, and notes this run for the next. */
function recordLastRun(supportDir: string, build: string): void {
  const path = join(crashDir(supportDir), 'run.json'), began = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  const last = began === undefined ? null : parseJson(readFileSync(path, 'utf8'));
  for (const file of isObject(last) ? crashDumps(supportDir) : []) {
    const at = statSync(file).mtimeMs;
    if (at < began!) continue;
    let crash: ReturnType<typeof dumpCrash> = null;
    try {
      crash = dumpCrash(readFileSync(file));
    } catch { /* one cut short, as by a power loss, must not keep the app from starting */ }
    if (crash === null || crash.pid !== (last as { pid: unknown }).pid) continue;
    recordError(supportDir, { component: 'shell', code: 'shell_process_gone', message: `main ${crash.link.type}`, at, build: String((last as { build: unknown }).build),
      fault: { cause: 'crashed', errors: [crash.link] } });
    break;
  }
  writeFileSync(path, JSON.stringify({ pid: process.pid, build }));
}

/** To be called before `ready`. An exception does not end the app: with a listener Electron shows no error box either. */
export function recordCrashes(supportDir: string, app: Pick<App, 'setPath' | 'on'>, reporter: Pick<CrashReporter, 'start'>, build: string,
  main: Pick<NodeJS.Process, 'on'> = process): void {
  const prune = () => { for (const dump of crashDumps(supportDir).slice(KEPT_DUMPS)) rmSync(dump, { force: true }); };
  // Sent on Windows alone, to every window, hidden ones too.
  app.on('browser-window-created', (_e, win) => { win.on('query-session-end', sessionEnding); });
  let quitting = false;
  app.on('will-quit', () => { quitting = true; });
  app.on('child-process-gone', (_e, { type, reason, exitCode, serviceName }) => {
    if (quitting || reason === 'clean-exit') return;
    if (endedWithSession(exitCode)) sessionEnding();
    if (reason !== 'killed') recordError(supportDir, { component: 'shell', code: 'shell_process_gone', message: `${type} ${reason} status=${exitCode}`, exit: exitCode, req: partOf(type, serviceName), fault: { cause: reason === 'oom' ? 'out_of_memory' : 'crashed' } });
    prune();
  });
  const threw = (e: unknown) => {
    console.error(e);
    const frame = e instanceof Error ? e.stack?.split('\n').find((line) => line.startsWith('    at '))?.trim() : undefined;
    recordError(supportDir, { component: 'shell', code: 'shell_exception', message: errorText(e), ...(frame !== undefined && { detail: frame }), fault: faultOf(e) });
  };
  main.on('uncaughtException', threw);
  main.on('unhandledRejection', threw);
  // A folder or dump that cannot be used costs the dumps, not the start.
  try {
    mkdirSync(crashDir(supportDir), { recursive: true }); // on Windows the reporter's process ends without its parent folder
    app.setPath('crashDumps', crashDir(supportDir));
    reporter.start({ uploadToServer: false });
    recordLastRun(supportDir, build);
    prune();
  } catch (e) {
    appendLog(supportDir, 'companion', `crash dumps not read: ${errorText(e)}`);
  }
}
