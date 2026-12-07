// The child-process steps the supervisors share. How each asks its child to stop, and how long it waits, stay the
// supervisor's; the restart backoff is common/agentd.ts `Backoff`.
import type { ChildProcess } from 'node:child_process';
import { closeSync, fchmodSync, fstatSync, openSync } from 'node:fs';
import { i18n } from '../common/i18n.ts';

export const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/** Opens `logPath` for appending with mode 0600 (also on a log that was there) and runs `launch` with its fd and size, closing
 *  this process's copy after; the failed state's reason when the log does not open. */
export function spawnWithLog(logPath: string, launch: (fd: number, size: number) => ChildProcess): ChildProcess | string {
  let fd = -1, size: number;
  try {
    fd = openSync(logPath, 'a', 0o600);
    fchmodSync(fd, 0o600);
    size = fstatSync(fd).size;
  } catch {
    if (fd !== -1) closeSync(fd);
    return i18n.t('appMain:child.logUnopened', { path: logPath });
  }
  try {
    return launch(fd, size);
  } finally {
    closeSync(fd);
  }
}

/** `ask`, then up to `graceMs` for `child` to exit before SIGKILL; resolves once it exited or the SIGKILL is sent. */
export function stopChild(child: ChildProcess, ask: () => void, graceMs: number): Promise<void> {
  ask();
  if (!running(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const exited = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      child.off('exit', exited);
      if (running(child)) child.kill('SIGKILL');
      resolve();
    }, graceMs);
    child.once('exit', exited);
  });
}
