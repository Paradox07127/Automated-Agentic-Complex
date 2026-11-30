// `<support_dir>/logs/`.
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { copyFile, type FileHandle, lstat, open, readdir, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { webLogsDir } from '../common/config.ts';
import { ERROR_LOG, type ErrorInput, ErrorLog } from '../common/error-record.ts';
import { ERROR_FILES, LOG_SOURCES, type LogSourceId } from '../common/log-line.ts';
import { DEFAULT_SUPPORT_DIR, DEFAULT_WEB_LOGS_DIR } from './config.ts';

const prepared = new Set<string>();

/** The pages' logs dir of `supportDir` (common/config.ts webLogsDir). */
export function webLogs(supportDir: string): string {
  return webLogsDir(supportDir, DEFAULT_SUPPORT_DIR, DEFAULT_WEB_LOGS_DIR);
}

/** The file of log source `id` (common/log-line.ts LOG_SOURCES) for `supportDir`. */
export function logPath(supportDir: string, id: LogSourceId): string {
  const s = LOG_SOURCES.find((x) => x.id === id)!;
  return join(s.dir === 'web' ? webLogs(supportDir) : join(supportDir, 'logs'), s.file);
}

/** A log past this moves to `<name>.1`, at shell start and while it runs. */
export const LOG_ROTATE_BYTES = 20 * 1024 * 1024;
/** How often appendLog looks at every log of its support dir, in ms. */
const ROTATE_CHECK_MS = 60_000;
const IDLE_CLOSE_MS = 5_000;
/** When each support dir's logs were last looked at for rotation, in ms. */
const rotationChecked = new Map<string, number>();

interface LogChannel {
  pending: string[];
  handle: FileHandle | null;
  bytes: number;
  draining: Promise<void> | null;
  scheduled: boolean;
  rotateRequested: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const channels = new Map<string, LogChannel>();
const activeRotations = new Set<Promise<void>>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', flushLogsSync);
}

function channelFor(path: string): LogChannel {
  let ch = channels.get(path);
  if (!ch) {
    ch = { pending: [], handle: null, bytes: 0, draining: null, scheduled: false, rotateRequested: false, idleTimer: null };
    channels.set(path, ch);
  }
  return ch;
}

async function closeChannelHandle(ch: LogChannel): Promise<void> {
  if (ch.idleTimer) {
    clearTimeout(ch.idleTimer);
    ch.idleTimer = null;
  }
  const handle = ch.handle;
  ch.handle = null;
  if (handle) {
    try {
      await handle.close();
    } catch { /* already closed */ }
  }
}

/** Copied to `.1` and emptied in place: a child holding it open in append mode writes on at its start. */
async function rotateFile(path: string): Promise<void> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size <= LOG_ROTATE_BYTES) return;
    await copyFile(path, `${path}.1`);
    await truncate(path, 0);
  } catch { /* gone meanwhile, or not ours to rotate */ }
}

function startDrain(path: string, ch: LogChannel): Promise<void> {
  if (ch.draining) return ch.draining;
  if (ch.idleTimer) {
    clearTimeout(ch.idleTimer);
    ch.idleTimer = null;
  }
  const run = (async () => {
    while (ch.pending.length > 0 || ch.rotateRequested) {
      if (ch.rotateRequested) {
        ch.rotateRequested = false;
        await closeChannelHandle(ch);
        await rotateFile(path);
        ch.bytes = 0;
      }
      if (ch.pending.length === 0) continue;
      // Left in `pending` until written, so an exit meanwhile writes it (flushLogsSync).
      const count = ch.pending.length, batch = ch.pending.join('');
      try {
        if (!ch.handle) {
          ch.handle = await open(path, 'a', 0o600);
          await ch.handle.chmod(0o600);
          ch.bytes = (await ch.handle.stat()).size;
        }
        await ch.handle.appendFile(batch);
        ch.bytes += Buffer.byteLength(batch);
      } catch {
        await closeChannelHandle(ch);
      }
      ch.pending.splice(0, count);
      if (ch.bytes > LOG_ROTATE_BYTES) {
        await closeChannelHandle(ch);
        await rotateFile(path);
        ch.bytes = 0;
      }
    }
  })().finally(() => {
    ch.draining = null;
    if (ch.pending.length > 0 || ch.rotateRequested) {
      void startDrain(path, ch);
    } else if (ch.handle) {
      ch.idleTimer = setTimeout(() => {
        if (!ch.draining && ch.pending.length === 0 && !ch.rotateRequested) void closeChannelHandle(ch);
      }, IDLE_CLOSE_MS);
      ch.idleTimer.unref();
    }
  });
  ch.draining = run;
  return run;
}

function enqueue(path: string, text: string): void {
  if (text === '') return;
  installExitHook();
  const ch = channelFor(path);
  ch.pending.push(text);
  if (!ch.draining && !ch.scheduled) {
    ch.scheduled = true;
    queueMicrotask(() => {
      ch.scheduled = false;
      void startDrain(path, ch);
    });
  }
}

/** Synchronous best-effort flush on process exit for lines still buffered in memory. */
function flushLogsSync(): void {
  for (const log of errorLogs.values()) log.flush(true);
  for (const [path, ch] of channels) {
    if (ch.pending.length === 0) continue;
    const batch = ch.pending.splice(0).join('');
    try {
      appendFileSync(path, batch, { mode: 0o600 });
      chmodSync(path, 0o600);
    } catch { /* exiting */ }
  }
}

/** Waits for every buffered log write and rotation in flight, and closes open log handles. */
export async function flushLogs(): Promise<void> {
  for (;;) {
    const rotations = [...activeRotations];
    for (const [path, ch] of channels) {
      if (ch.scheduled) {
        ch.scheduled = false;
        void startDrain(path, ch);
      } else if ((ch.pending.length > 0 || ch.rotateRequested) && !ch.draining) {
        void startDrain(path, ch);
      }
    }
    const drains = [...channels.values()].map((ch) => ch.draining).filter((p): p is Promise<void> => p !== null);
    if (rotations.length === 0 && drains.length === 0) break;
    await Promise.all([...rotations, ...drains]);
  }
  await Promise.all([...channels.values()].map((ch) => closeChannelHandle(ch)));
}

/** Each `.log`, error.jsonl and agentd-error.jsonl of `<supportDir>/logs` past LOG_ROTATE_BYTES, including the ones children hold open. */
export function rotateLogs(supportDir: string): Promise<void> {
  rotationChecked.set(supportDir, Date.now());
  const logs = join(supportDir, 'logs');
  const task = (async () => {
    let names: string[] = [];
    try {
      names = await readdir(logs);
    } catch {
      return;
    }
    const targets = names.filter((name) => name.endsWith('.log') || Object.values<string>(ERROR_FILES).includes(name));
    // Through the path's channel, so no shell write lands between the copy and the truncate.
    await Promise.all(targets.map((name) => {
      const path = join(logs, name), ch = channelFor(path);
      ch.rotateRequested = true;
      return startDrain(path, ch);
    }));
  })().finally(() => {
    activeRotations.delete(task);
  });
  activeRotations.add(task);
  return task;
}

/** Once per support dir: the directories 0700, every log 0600, a `.log` over 20 MiB moved to `.log.1`. */
export function prepareLogs(supportDir: string): void {
  if (prepared.has(supportDir)) return;
  prepared.add(supportDir);
  const logs = join(supportDir, 'logs');
  for (const dir of [supportDir, logs]) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    } catch { /* the next write reports nothing either */ }
  }
  let names: string[] = [];
  try {
    names = readdirSync(logs);
  } catch { /* no logs yet */ }
  for (const name of names) {
    const path = join(logs, name);
    try {
      const st = lstatSync(path);
      if (!st.isFile()) continue;
      chmodSync(path, 0o600);
      if (name.endsWith('.log') && st.size > LOG_ROTATE_BYTES) renameSync(path, `${path}.1`);
    } catch { /* gone meanwhile */ }
  }
  rotationChecked.set(supportDir, Date.now());
}

/** `yyyy-MM-ddTHH:mm:ss.SSS±hh:mm` in local time. */
function timestamp(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const offset = -d.getTimezoneOffset(), sign = offset >= 0 ? '+' : '-', abs = Math.abs(offset);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    + `.${p(d.getMilliseconds(), 3)}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

/** Appends timestamped lines to the log of `source`, which moves to `.1` once past LOG_ROTATE_BYTES; at most once a
 *  minute it looks at the other logs too (rotateLogs). */
export function appendLog(supportDir: string, component: string, line: string, source: LogSourceId = 'companion'): void {
  prepareLogs(supportDir);
  const prefix = `${timestamp(new Date())} pid=${process.pid} ${component}: `;
  const path = logPath(supportDir, source);
  const text = line.split(/\r?\n|\r/).filter((part) => part !== '').map((part) => prefix + part + '\n').join('');
  enqueue(path, text);
  if (Date.now() - (rotationChecked.get(supportDir) ?? 0) >= ROTATE_CHECK_MS) void rotateLogs(supportDir);
}

const errorLogs = new Map<string, ErrorLog>();

/** Adds a record to `<supportDir>/logs/error.jsonl` (common/error-record.ts ErrorLog); its held counts go out within a minute. */
export function recordError(supportDir: string, input: ErrorInput): void {
  let log = errorLogs.get(supportDir);
  if (!log) {
    prepareLogs(supportDir);
    const path = join(supportDir, 'logs', ERROR_FILES.shell);
    log = new ErrorLog((text) => enqueue(path, text));
    errorLogs.set(supportDir, log);
    const flushing = log;
    setInterval(() => flushing.flush(), ERROR_LOG.windowMs).unref();
  }
  log.record(input);
}

/** At quit: every count still held. */
export function flushErrors(): void {
  for (const log of errorLogs.values()) log.flush(true);
}
