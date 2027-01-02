// `<support_dir>/logs/`.
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { appendFile, copyFile, lstat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { localIso } from '../../../../protocol/ui-bridge/time.mts';
import { faultOf, type Link, slipped } from '../../../../protocol/errors/fault.ts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import { ERROR_LOG, type ErrorInput, ErrorLog } from '../common/error-record.ts';
import { endedByCrash, endedOutside, endedWithSession } from '../common/report.ts';
import { ERROR_FILES, LOG_SOURCES } from '../common/log-line.ts';
import { DEFAULT_SUPPORT_DIR, DEFAULT_WEB_LOGS_DIR } from './config.ts';
import type { LogSourceId } from '../../../../protocol/ui-bridge/shell.mts';

/** The directory of the pages' `ui.log`: the installed app's under ~/Library/Logs, any other support dir's `logs`. */
export function webLogs(supportDir: string): string {
  return supportDir === DEFAULT_SUPPORT_DIR ? DEFAULT_WEB_LOGS_DIR : join(supportDir, 'logs');
}

/** The file of log source `id` (common/log-line.ts LOG_SOURCES) for `supportDir`. */
export function logPath(supportDir: string, id: LogSourceId): string {
  const s = LOG_SOURCES.find((x) => x.id === id)!;
  return join(s.dir === 'web' ? webLogs(supportDir) : join(supportDir, 'logs'), s.file);
}

/** A log past this moves to `<name>.1`, at shell start and while it runs. */
const LOG_ROTATE_BYTES = 20 * 1024 * 1024;
const PREPARE_MS = 60_000;
/** When each support dir's logs were last prepared, in ms. */
const prepared = new Map<string, number>();

interface LogFile {
  pending: string[];
  rotate: boolean;
  draining: Promise<void> | null;
}

const files = new Map<string, LogFile>();
process.once('exit', () => flushLogsSync());

function logFile(path: string): LogFile {
  let file = files.get(path);
  if (!file) files.set(path, file = { pending: [], rotate: false, draining: null });
  return file;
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

function drain(path: string, file: LogFile): void {
  file.draining ??= (async () => {
    // The lines logged together are one write.
    await null;
    while (file.pending.length > 0 || file.rotate) {
      if (file.rotate) {
        file.rotate = false;
        await rotateFile(path);
      }
      // Left in `pending` until written, so an exit meanwhile writes it (flushLogsSync).
      const count = file.pending.length;
      if (count > 0) await appendFile(path, file.pending.join(''), { mode: 0o600 }).catch(() => {});
      file.pending.splice(0, count);
    }
    file.draining = null;
  })();
}

function enqueue(path: string, text: string): void {
  if (text === '') return;
  const file = logFile(path);
  file.pending.push(text);
  drain(path, file);
}

/** Synchronous best-effort flush on process exit for lines still buffered in memory; with `toStderr` the lines that cannot
 *  be appended go to stderr, which a launch's own output keeps. */
export function flushLogsSync(toStderr = false): void {
  flushErrors();
  for (const [path, { pending }] of files) {
    if (pending.length === 0) continue;
    const batch = pending.splice(0).join('');
    try {
      appendFileSync(path, batch, { mode: 0o600 });
    } catch {
      if (toStderr) process.stderr.write(batch);
    }
  }
}

/** Waits for every buffered log write and rotation in flight. */
export async function flushLogs(): Promise<void> {
  for (;;) {
    const drains = [...files.values()].flatMap((f) => f.draining ?? []);
    if (drains.length === 0) return;
    await Promise.all(drains);
  }
}

/** At most once a minute: the directories 0700, every log 0600, and each `.log`, error.jsonl and agentd-error.jsonl past
 *  LOG_ROTATE_BYTES moved to `.1`, including the ones children hold open. */
function prepareLogs(supportDir: string): void {
  const now = Date.now();
  if (now - (prepared.get(supportDir) ?? -Infinity) < PREPARE_MS) return;
  prepared.set(supportDir, now);
  const logs = join(supportDir, 'logs');
  let names: string[];
  // The user can delete the folder, or close it to us, while the app runs.
  try {
    for (const dir of [supportDir, logs]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
    names = readdirSync(logs);
  } catch { return; }
  for (const name of names) {
    const path = join(logs, name);
    try {
      if (!lstatSync(path).isFile()) continue;
      chmodSync(path, 0o600);
    } catch { continue; /* gone meanwhile */ }
    if (!name.endsWith('.log') && !Object.values<string>(ERROR_FILES).includes(name)) continue;
    // Through the path's queue, so no shell write lands between the copy and the truncate.
    const file = logFile(path);
    file.rotate = true;
    drain(path, file);
  }
}

/** Appends timestamped lines to the log of `source`. */
export function appendLog(supportDir: string, component: string, line: string, source: LogSourceId = 'companion'): void {
  prepareLogs(supportDir);
  const now = Date.now(), prefix = `${localIso(now, new Date(now).getTimezoneOffset(), true)} pid=${process.pid} ${component}: `;
  const path = logPath(supportDir, source);
  const text = line.split(/\r?\n|\r/).filter((part) => part !== '').map((part) => prefix + part + '\n').join('');
  enqueue(path, text);
}

const errorLogs = new Map<string, ErrorLog>();
let build: string | undefined, ownDir: string | undefined;

/** `id`: the build every record from here on names (common/report.ts BUILD); `supportDir`: where `slip` records. */
export function setErrorBuild(id: string, supportDir: string): void {
  build = id;
  ownDir = supportDir;
}

/** How long after Windows asked to end the session a process's end is the system's doing; another app can still call it off. */
const SESSION_END_MS = 120_000;
let sessionEnds = -Infinity;
export function sessionEnding(): void {
  sessionEnds = Date.now();
}

/** Adds a record to `<supportDir>/logs/error.jsonl` (common/error-record.ts ErrorLog); its held counts go out within a minute.
 *  The end of a process that the system or the user ended is no error; while the session ends, that is each without an error
 *  of its own: a traceback, an `error:` line or a crash. */
export function recordError(supportDir: string, input: ErrorInput): void {
  if (endedWithSession(input.exit)) sessionEnding(); // Windows ends the children before it asks the shell, or without asking
  const ofProcess = input.exit !== undefined || input.pid !== undefined, { cause, errors = [] } = input.fault ?? {};
  const told = cause !== 'timed_out' && errors.length > 0 || endedByCrash(input.exit);
  if (endedOutside(input.exit) || ofProcess && !told && Date.now() - sessionEnds < SESSION_END_MS) return;
  let log = errorLogs.get(supportDir);
  if (!log) {
    prepareLogs(supportDir);
    const path = join(supportDir, 'logs', ERROR_FILES.shell);
    log = new ErrorLog((text) => enqueue(path, text), Date.now, build);
    errorLogs.set(supportDir, log);
    setInterval(log.flush.bind(log), ERROR_LOG.windowMs).unref();
  }
  log.record(input);
}

/** For an error the app goes on after: recorded when the program itself made it. */
export function slip(e: unknown): void {
  if (ownDir !== undefined && slipped(e)) recordError(ownDir, { component: 'shell', code: 'shell_exception', message: errorText(e), fault: faultOf(e) });
}

const waiting = new Set<() => void>();

/** Records how a native process ended once `crash` tells where; without its place at quit. */
export function recordCrash(supportDir: string, input: ErrorInput, crash: Promise<Link | null>): void {
  const at = Date.now();
  let done = false;
  const record = (link: Link | null) => {
    waiting.delete(bare);
    if (done) return;
    done = true;
    recordError(supportDir, { ...input, at, fault: { ...input.fault, ...(link !== null && { errors: [link] }) } });
  }, bare = () => record(null);
  waiting.add(bare);
  void crash.then(record, bare);
}

/** At quit: every count still held. */
export function flushErrors(): void {
  for (const record of [...waiting]) record();
  flushCounts();
}

export function flushCounts(): void {
  for (const log of errorLogs.values()) log.flush(true);
}
