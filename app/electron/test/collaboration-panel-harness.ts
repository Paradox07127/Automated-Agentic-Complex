// Starts collaboration-panel-driver.ts in Electron with the shell's real preload, both bundled the way build.mjs bundles them, and
// the web UI's own build of the page.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { build, type BuildOptions } from 'esbuild';
import type { Command } from './collaboration-panel-driver.ts';

const ROOT = resolve(import.meta.dirname, '..');
const PATH_FILE = join(ROOT, 'node_modules/electron/path.txt');
const WEB = resolve(ROOT, '../../web'), VITE = join(WEB, 'node_modules/vite/bin/vite.js');

/** The test's skip reason, or false when it can open the panel. */
export const NO_PANEL = !existsSync(PATH_FILE) ? 'no Electron runtime; run node node_modules/electron/install.js'
  : !existsSync(VITE) ? 'no web packages; run npm ci in web' : false;

export interface PanelDriver {
  send<T = unknown>(command: Command): Promise<T>;
  close(): Promise<void>;
}

export async function launchPanel(): Promise<PanelDriver> {
  const dir = mkdtempSync(join(tmpdir(), 'acp-'));
  // Electron's main process on Windows reads nothing from a stdin pipe, so the driver connects to a socket.
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\acp-${randomUUID()}` : join(dir, 's');
  const server = createServer();
  let child: ChildProcess | undefined, socket: Socket | undefined;
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let next = 1, exited: Error | null = null;
  try {
    mkdirSync(join(dir, 'data'));
    await new Promise<void>(listening => server.listen(address, listening));
    const shared: BuildOptions = { bundle: true, platform: 'node', target: 'node24', external: ['electron'], logLevel: 'warning' };
    await build({ ...shared, entryPoints: [join(ROOT, 'test/collaboration-panel-driver.ts')], format: 'esm', outfile: join(dir, 'main.mjs') });
    await build({ ...shared, entryPoints: [join(ROOT, 'src/preload/index.ts')], format: 'cjs', outfile: join(dir, 'preload.cjs') });
    await promisify(execFile)(process.execPath, [VITE, 'build', '--outDir', join(dir, 'web'), '--logLevel', 'error', '--bypass-lock'], { cwd: WEB });
    const binary = join(ROOT, 'node_modules/electron/dist', readFileSync(PATH_FILE, 'utf8').trim());
    child = spawn(binary, [join(dir, 'main.mjs'), join(dir, 'preload.cjs'), join(dir, 'web'), join(dir, 'data'), address], { stdio: ['ignore', 'ignore', 'inherit'] });
    socket = await new Promise<Socket>((resolveStart, rejectStart) => {
      server.once('connection', resolveStart);
      child!.once('exit', code => {
        exited = new Error('the panel driver exited with ' + code);
        rejectStart(exited);
        for (const w of waiting.values()) w.reject(exited);
        waiting.clear();
      });
    });
    createInterface({ input: socket }).on('line', line => {
      const reply = JSON.parse(line) as { id: number; value?: unknown; error?: string };
      const w = waiting.get(reply.id)!;
      waiting.delete(reply.id);
      if (reply.error) w.reject(new Error(reply.error));
      else w.resolve(reply.value);
    });
  } catch (error) {
    child?.kill();
    server.close();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const driver = child, link = socket;
  return {
    send<T>(command: Command) {
      const id = next++;
      return new Promise<T>((resolveSend, rejectSend) => {
        if (exited !== null) return rejectSend(exited);
        waiting.set(id, { resolve: value => resolveSend(value as T), reject: rejectSend });
        link.write(JSON.stringify({ ...command, id }) + '\n');
      });
    },
    async close() {
      const gone = new Promise(resolveExit => driver.once('exit', resolveExit));
      if (driver.exitCode === null) {
        link.destroy();
        await Promise.race([gone, new Promise(resolveWait => setTimeout(resolveWait, 5000))]);
        if (driver.exitCode === null) driver.kill();
      }
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
