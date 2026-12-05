// agentd's command-line tools (motion_tool.py, character_tool.py).
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { type ImportProgress, parseProgress } from '../../common/import-state.ts';
import type { ToolResult } from './context.ts';

/** `<python> <pythonFlags> <agentdDir>/<script> <args>`. Stdout is read as it comes, each progress line going to `progress`;
 *  `signal` sends the tool SIGTERM, and the result still waits for its exit, which releases the library lock. */
export function runAgentdTool(python: string, pythonFlags: string[], agentdDir: string, script: string, args: string[],
  progress?: (p: ImportProgress) => void, signal?: AbortSignal): Promise<ToolResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [...pythonFlags, join(agentdDir, script), ...args], { cwd: agentdDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => child.kill('SIGTERM');
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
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
    child.on('error', reject);
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop);
      read(partial.replace(/\r$/, ''));
      resolve({ last, status: code ?? -1, stderr: code === 0 ? '' : stderr });
    });
  });
}
