// agentd's command-line tools (motion_tool.py, character_tool.py).
import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { type ImportProgress, parseProgress } from '../../common/import-state.ts';
import type { ToolResult } from './context.ts';

/** Default grace period between SIGTERM and SIGKILL when stopping active tools at shutdown or abort. */
const DEFAULT_STOP_TIMEOUT_MS = 3000;
/** Final bounded wait after SIGKILL so shutdown never hangs on an unkillable process. */
const FORCE_KILL_WAIT_MS = 1000;

interface ActiveTool {
  child: ChildProcess;
  done: Promise<void>;
}

const activeTools = new Set<ActiveTool>();
let exitHookRegistered = false;

function safeKill(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch { /* already exited */ }
}

function registerExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const tool of activeTools) safeKill(tool.child, 'SIGKILL');
  });
}

/** Number of currently running `runAgentdTool` child processes. */
export function activeToolCount(): number {
  return activeTools.size;
}

/** Terminates every active `runAgentdTool` child process and waits up to `timeoutMs` for clean exit before sending SIGKILL. */
export async function stopTools(timeoutMs = DEFAULT_STOP_TIMEOUT_MS): Promise<void> {
  const snapshot = [...activeTools];
  if (snapshot.length === 0) return;
  for (const tool of snapshot) safeKill(tool.child, 'SIGTERM');
  const allExited = Promise.all(snapshot.map((tool) => tool.done)).then(() => true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
  });
  const clean = await Promise.race([allExited, timedOut]);
  clearTimeout(timer);
  if (clean) return;
  const remaining = snapshot.filter((tool) => activeTools.has(tool));
  if (remaining.length === 0) return;
  for (const tool of remaining) safeKill(tool.child, 'SIGKILL');
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(remaining.map((tool) => tool.done)),
    new Promise<void>((resolve) => {
      forceTimer = setTimeout(resolve, Math.min(Math.max(0, timeoutMs), FORCE_KILL_WAIT_MS));
    }),
  ]);
  clearTimeout(forceTimer);
}

/** `<python> <pythonFlags> <agentdDir>/<script> <args>`. Stdout is read as it comes, each progress line going to `progress`;
 *  `signal` sends the tool SIGTERM (escalating to SIGKILL if it ignores SIGTERM), and the result still waits for its exit,
 *  which releases the library lock. */
export function runAgentdTool(python: string, pythonFlags: string[], agentdDir: string, script: string, args: string[],
  progress?: (p: ImportProgress) => void, signal?: AbortSignal): Promise<ToolResult> {
  if (signal?.aborted) return Promise.resolve({ last: '', status: -1, stderr: '' });
  registerExitHook();
  return new Promise((resolve, reject) => {
    const child = spawn(python, [...pythonFlags, join(agentdDir, script), ...args], { cwd: agentdDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let markDone!: () => void;
    const done = new Promise<void>((r) => { markDone = r; });
    const tracked: ActiveTool = { child, done };
    activeTools.add(tracked);

    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      safeKill(child, 'SIGTERM');
      if (killTimer === null) {
        killTimer = setTimeout(() => safeKill(child, 'SIGKILL'), DEFAULT_STOP_TIMEOUT_MS);
        killTimer.unref();
      }
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', stop);
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      activeTools.delete(tracked);
      markDone();
    };
    signal?.addEventListener('abort', stop, { once: true });

    let partial = '', last = '', stderr = '';
    const read = (line: string) => {
      if (line === '') return;
      const p = parseProgress(line);
      if (p === null) last = line;
      else progress?.(p);
    };
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      const lines = (partial + d).split(/\r?\n/);
      partial = lines.pop()!;
      lines.forEach(read);
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-8192); });
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      cleanup();
      read(partial.replace(/\r$/, ''));
      resolve({ last, status: code ?? -1, stderr: code === 0 ? '' : stderr });
    });
  });
}
