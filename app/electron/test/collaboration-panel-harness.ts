// Starts collaboration-panel-driver.ts in Electron with the shell's real preload, both bundled the way build.mjs bundles them.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { build, type BuildOptions } from 'esbuild';
import type { Command } from './collaboration-panel-driver.ts';

const ROOT = resolve(import.meta.dirname, '..');
const PATH_FILE = join(ROOT, 'node_modules/electron/path.txt');

/** The test's skip reason, or false when it can open the panel. */
export const NO_PANEL = process.platform === 'win32' ? "Electron's main process on Windows reads nothing from a stdin pipe, so the driver gets no command"
  : !existsSync(PATH_FILE) ? 'no Electron runtime; run node node_modules/electron/install.js' : false;

export interface PanelDriver {
  send<T = unknown>(command: Command): Promise<T>;
  close(): Promise<void>;
}

export async function launchPanel(): Promise<PanelDriver> {
  const dir = mkdtempSync(join(tmpdir(), 'acp-'));
  let child: ChildProcess | undefined;
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let next = 1, exited: Error | null = null;
  try {
    mkdirSync(join(dir, 'data'));
    const shared: BuildOptions = { bundle: true, platform: 'node', target: 'node24', external: ['electron'], logLevel: 'warning' };
    await build({ ...shared, entryPoints: [join(ROOT, 'test/collaboration-panel-driver.ts')], format: 'esm', outfile: join(dir, 'main.mjs') });
    await build({ ...shared, entryPoints: [join(ROOT, 'src/preload/index.ts')], format: 'cjs', outfile: join(dir, 'preload.cjs') });
    const binary = join(ROOT, 'node_modules/electron/dist', readFileSync(PATH_FILE, 'utf8').trim());
    child = spawn(binary, [join(dir, 'main.mjs'), join(dir, 'preload.cjs'), join(dir, 'data')], { stdio: ['pipe', 'pipe', 'inherit'] });
    const started = new Promise<void>((resolveStart, rejectStart) => {
      waiting.set(0, { resolve: () => resolveStart(), reject: rejectStart });
      child!.once('exit', code => {
        exited = new Error('the panel driver exited with ' + code);
        for (const w of waiting.values()) w.reject(exited);
        waiting.clear();
      });
    });
    createInterface({ input: child.stdout! }).on('line', line => {
      let reply: { id: number; value?: unknown; error?: string };
      try { reply = JSON.parse(line); } catch { return; }
      const w = waiting.get(reply.id);
      if (!w) return;
      waiting.delete(reply.id);
      if (reply.error) w.reject(new Error(reply.error));
      else w.resolve(reply.value);
    });
    await started;
  } catch (error) {
    child?.kill();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const driver = child!;
  return {
    send<T>(command: Command) {
      const id = next++;
      return new Promise<T>((resolveSend, rejectSend) => {
        if (exited !== null) return rejectSend(exited);
        waiting.set(id, { resolve: value => resolveSend(value as T), reject: rejectSend });
        driver.stdin!.write(JSON.stringify({ ...command, id }) + '\n');
      });
    },
    async close() {
      const gone = new Promise(resolveExit => driver.once('exit', resolveExit));
      if (driver.exitCode === null) {
        driver.stdin!.write(JSON.stringify({ op: 'quit', id: next++ }) + '\n');
        await Promise.race([gone, new Promise(resolveWait => setTimeout(resolveWait, 5000))]);
        if (driver.exitCode === null) driver.kill();
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
