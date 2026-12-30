// What is left when the shell or one of its Chromium processes dies: a dump on this machine and a line in error.jsonl.
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { App, CrashReporter } from 'electron';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { recordError } from './log.ts';
import { faultOf } from '../../../../protocol/errors/fault.ts';

const KEPT_DUMPS = 3;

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

/** To be called before `ready`. An exception does not end the app: with a listener Electron shows no error box either. */
export function recordCrashes(supportDir: string, app: Pick<App, 'setPath' | 'on'>, reporter: Pick<CrashReporter, 'start'>,
  main: Pick<NodeJS.Process, 'on'> = process): void {
  app.setPath('crashDumps', crashDir(supportDir));
  reporter.start({ uploadToServer: false });
  const prune = () => { for (const dump of crashDumps(supportDir).slice(KEPT_DUMPS)) rmSync(dump, { force: true }); };
  prune();
  let quitting = false;
  app.on('will-quit', () => { quitting = true; });
  app.on('child-process-gone', (_e, { type, reason, exitCode }) => {
    if (quitting || reason === 'clean-exit') return;
    recordError(supportDir, { component: 'shell', code: 'shell_process_gone', message: `${type} ${reason} status=${exitCode}`, exit: exitCode, fault: { cause: reason === 'oom' ? 'out_of_memory' : 'crashed' } });
    prune();
  });
  const threw = (e: unknown) => {
    console.error(e);
    const frame = e instanceof Error ? e.stack?.split('\n').find((line) => line.startsWith('    at '))?.trim() : undefined;
    recordError(supportDir, { component: 'shell', code: 'shell_exception', message: errorText(e), ...(frame !== undefined && { detail: frame }), fault: faultOf(e) });
  };
  main.on('uncaughtException', threw);
  main.on('unhandledRejection', threw);
}
