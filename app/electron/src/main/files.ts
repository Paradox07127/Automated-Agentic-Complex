// Whole-file writes the shell's readers never see half done.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { asObject, errorText } from '../../../../protocol/ui-bridge/values.mts';

/** Writes `content` to a new temporary file beside `path`, syncs it to disk and renames it over `path`; `mode` is the new file's. */
export function writeAtomic(path: string, content: string | Uint8Array, mode?: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  // Whatever an earlier process left at this name goes first; `wx` then refuses anything put back in between.
  rmSync(temp, { force: true });
  const fd = openSync(temp, 'wx', mode);
  try {
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameRetrying(temp, path);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

const saving = new Map<string, Promise<void>>();

/** Writes a file where the user chose, which can be a slow drive, without holding the main loop. A second write of the same
 *  file starts once the first ended: two at once would mix their bytes. */
export function saveAt(path: string, content: Uint8Array): Promise<void> {
  const saved: Promise<void> = Promise.allSettled([saving.get(path)]).then(() => writeFile(path, content, { mode: 0o600 }))
    .finally(() => { if (saving.get(path) === saved) saving.delete(path); });
  saving.set(path, saved);
  return saved;
}

/** `renameSync`, tried up to 5 times 100 ms apart while the file (or one in the directory) is held: on Windows a virus scanner or
 *  indexer can hold a file just written for a moment (as Chromium's ImportantFileWriter retries its ReplaceFile). */
function renameRetrying(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt === 5 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** An empty object for a missing file or one moved aside. Only null means the original is still there
 *  unread, so the caller must leave it in place. */
export function readJson(path: string, log: (line: string) => void): Record<string, unknown> | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    log(`unreadable not read ${path}: ${errorText(e)}`);
    return null;
  }
  try {
    const v = asObject(JSON.parse(text));
    if (v !== null) return v;
  } catch { /* moved below */ }
  try {
    renameSync(path, `${path}.unreadable`);
    log(`unreadable moved ${path} to ${path}.unreadable`);
    return {};
  } catch (e) {
    log(`unreadable not moved ${path}: ${errorText(e)}`);
    return null;
  }
}

export function writeJson(path: string, value: unknown, log: (line: string) => void): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeAtomic(path, JSON.stringify(value), 0o600);
  } catch (e) {
    log(`write_failed ${path} ${errorText(e)}`);
  }
}
