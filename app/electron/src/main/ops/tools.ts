// agentd's command-line tools (motion_tool.py, character_tool.py, model_tool.py).
import { type ChildProcess, execFile, spawn, spawnSync } from 'node:child_process';
import { join, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { memoryCause } from '../../../../../protocol/errors/fault.ts';
import { ERROR_LOG, type ErrorInput } from '../../common/error-record.ts';
import { type ImportProgress, parseProgress } from '../../common/import-state.ts';
import { isObject, parseJson } from '../../common/json.ts';
import { tracebackOf } from '../child.ts';
import { shellPlatform, windowsFolders } from '../platform/index.ts';
import type { ToolResult } from './context.ts';

/** Between SIGTERM and SIGKILL. */
const STOP_TIMEOUT_MS = 3000;
/** The wait after SIGKILL: shutdown never hangs on a process that does not end. */
const KILL_WAIT_MS = 1000;

interface ActiveTool {
  child: ChildProcess;
  done: Promise<void>;
  /** Asked to stop: what it started ends with it. */
  stopped: boolean;
}

const activeTools = new Set<ActiveTool>();

const windows = shellPlatform() === 'windows';

/** taskkill's command that ends `pid` and every process under it. */
const taskkill = (pid: number): [string, string[]] =>
  [win32.join(windowsFolders(process.env).systemRoot, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)]];

/** `signal` to the tool's process group, which outlives the tool while a process it started runs. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch { /* none of it is left */ }
}

/** Stops the tool and every process it started; Windows knows no SIGTERM and ends them at once. */
function killTree(tool: ActiveTool, signal: 'SIGTERM' | 'SIGKILL'): void {
  const { child } = tool;
  if (child.pid === undefined) return;
  tool.stopped = true;
  if (!windows) return signalGroup(child.pid, signal);
  if (child.exitCode !== null || child.signalCode !== null) return;
  execFile(...taskkill(child.pid), { windowsHide: true }, (error) => { if (error) child.kill(); });
}

process.once('exit', () => {
  for (const { child: { pid } } of activeTools) {
    if (pid === undefined) continue;
    if (windows) spawnSync(...taskkill(pid), { windowsHide: true });
    else signalGroup(pid, 'SIGKILL');
  }
});

/** Ends every running tool and what it started, SIGKILL after `timeoutMs`. */
export async function stopTools(timeoutMs = STOP_TIMEOUT_MS): Promise<void> {
  for (const [signal, ms] of [['SIGTERM', timeoutMs], ['SIGKILL', KILL_WAIT_MS]] as const) {
    const tools = [...activeTools];
    if (tools.length === 0) return;
    for (const tool of tools) killTree(tool, signal);
    await Promise.race([Promise.all(tools.map((tool) => tool.done)), delay(ms, undefined, { ref: false })]);
  }
}

/** Whether a tool's last line is a failure it tells: `{reason, detail}` or `<code>[: <detail>]`. */
function toldWhy(stderr: string): boolean {
  const last = stderr.trimEnd().split(/\r?\n/).at(-1)!;
  return isObject(parseJson(last)) || /^[a-z][a-z0-9_]*(: .+)?$/.test(last);
}

/** `<python> <pythonFlags> <agentdDir>/<script> <args>`. Stdout is read as it comes, each progress line going to `progress`;
 *  `signal` sends the tool and what it started SIGTERM (escalating to SIGKILL if they ignore it), and the
 *  result still waits for its exit, which releases the library lock. `died` gets the record of one that an error of its own ended. */
export function runAgentdTool(python: string, pythonFlags: string[], agentdDir: string, script: string, args: string[],
  progress?: (p: ImportProgress) => void, signal?: AbortSignal, died?: (e: ErrorInput) => void): Promise<ToolResult> {
  if (signal?.aborted) return Promise.resolve({ last: '', status: -1, stderr: '' });
  return new Promise((resolve, reject) => {
    const child = spawn(python, [...pythonFlags, join(agentdDir, script), ...args], { cwd: agentdDir, windowsHide: true, detached: !windows,
      stdio: ['ignore', 'pipe', 'pipe'] });
    const { promise: done, resolve: markDone } = Promise.withResolvers<void>();
    const tracked: ActiveTool = { child, done, stopped: false };
    activeTools.add(tracked);

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      killTree(tracked, 'SIGTERM');
      killTimer = setTimeout(() => killTree(tracked, 'SIGKILL'), STOP_TIMEOUT_MS).unref();
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', stop);
      clearTimeout(killTimer);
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
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-32768); });
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    // One that ignored SIGTERM would outlive the tool, and one that holds its pipes would keep `close` from coming.
    child.on('exit', () => { if (tracked.stopped && !windows) signalGroup(child.pid!, 'SIGKILL'); });
    child.on('close', (code, how) => {
      cleanup();
      read(partial.replace(/\r$/, ''));
      if (code !== 0 && !tracked.stopped) {
        const link = tracebackOf(stderr);
        if (link !== null || !toldWhy(stderr)) {
          died?.({ component: 'agentd', code: 'internal_error', message: `${script} ${args[0]}`, detail: stderr.trim().slice(-ERROR_LOG.maxDetail),
            ...(link === null && { exit: how ?? code! }), fault: { cause: memoryCause(stderr) ?? (link === null ? 'crashed' : 'unknown'), errors: link === null ? [] : [link] } });
        }
      }
      resolve({ last, status: code ?? -1, stderr });
    });
  });
}
