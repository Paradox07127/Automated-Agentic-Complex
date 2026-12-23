// The child-process steps the supervisors share. How each asks its child to stop, and how long it waits, stay the
// supervisor's; the restart backoff is common/agentd.ts `Backoff`.
import type { ChildProcess } from 'node:child_process';
import { closeSync, fchmodSync, fstatSync, openSync, readSync } from 'node:fs';
import { detailOf, type Failure, MAX_DETAIL } from '../common/c3.ts';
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

/** What a run that exited on its own last wrote to `path` from byte `from` on (its last 64 KiB): its last Python traceback,
 *  else its last `error:` line, else all of it; the first MAX_DETAIL characters of an `error:`
 *  line, the last of anything else, null when it wrote nothing. */
export function exitCause(path: string, from: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size, start = Math.max(from <= size ? from : 0, size - 65536), chunk = Buffer.alloc(size - start);
    const text = chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, start)).toString('utf8').replace(/\r\n/g, '\n').trim();
    if (text === '') return null;
    const traceback = text.lastIndexOf('Traceback (most recent call last):');
    // agentd stamps each stderr line `<time> pid=<n> ` (daemon/main.py TimestampedStderr).
    const error = traceback !== -1 ? undefined : text.split('\n').map((l) => l.replace(/^\S+ pid=\d+ /, '')).findLast((l) => l.startsWith('error:'));
    if (error !== undefined) return [...error].slice(0, MAX_DETAIL).join('');
    return [...(traceback !== -1 ? text.slice(traceback) : text)].slice(-MAX_DETAIL).join('');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The failure of an `error: <code>: <detail>` line (protocol/errors/README.md); null for any other line. */
export function errorLineFailure(line: string): Failure | null {
  const m = /^error: ([a-z][a-z0-9_]*)(?:: (.+))?$/s.exec(line);
  if (m === null) return null;
  const detail = m[2] === undefined ? undefined : detailOf([...m[2]].slice(0, MAX_DETAIL).join(''));
  return { code: m[1]!, ...(detail !== undefined && { detail }) };
}
