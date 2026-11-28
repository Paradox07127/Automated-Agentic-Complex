// The child-process steps the supervisors share. How each asks its child to stop, and how long it waits, stay the
// supervisor's; the restart backoff is common/agentd.ts `Backoff`.
import type { ChildProcess } from 'node:child_process';
import { closeSync, fchmodSync, openSync } from 'node:fs';

export const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/** Opens `logPath` for appending with mode 0600 (also on a log that was there) and runs `launch` with its fd, closing this
 *  process's copy after; the failed state's reason when the log does not open. */
export function spawnWithLog(logPath: string, launch: (fd: number) => ChildProcess): ChildProcess | string {
  let fd = -1;
  try {
    fd = openSync(logPath, 'a', 0o600);
    fchmodSync(fd, 0o600);
  } catch {
    if (fd !== -1) closeSync(fd);
    return `无法打开日志 ${logPath}`;
  }
  try {
    return launch(fd);
  } finally {
    closeSync(fd);
  }
}

/** `ask`, then up to `graceMs` for `child` to exit before SIGKILL; resolves once it exited or the SIGKILL is sent. */
export async function stopChild(child: ChildProcess, ask: () => void, graceMs: number): Promise<void> {
  ask();
  const deadline = performance.now() + graceMs;
  while (running(child) && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(50, deadline - performance.now())));
  }
  if (running(child)) child.kill('SIGKILL');
}
