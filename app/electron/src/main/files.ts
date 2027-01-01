// Whole-file writes the shell's readers never see half done.
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

/** Replaces the file the user chose, which can be on a slow drive, without holding the main loop: `write` makes the new one at
 *  the path it gets, beside `path`, and only a whole one takes its place. A second save of the same file starts once the first ended. */
export function saveAt(path: string, write: (temp: string) => Promise<unknown>): Promise<void> {
  const replace = async () => {
    const temp = join(dirname(path), `.${randomUUID()}${extname(path).toLowerCase()}`);
    try {
      await write(temp);
      const file = await open(temp, 'r+');
      await file.sync().finally(() => file.close());
      for (let attempt = 1; ; attempt++) {
        try {
          return await rename(temp, path);
        } catch (e) {
          throwUnlessHeld(e, attempt);
          await delay(100);
        }
      }
    } catch (e) {
      await rm(temp, { force: true }).catch(() => {}); // why the save failed says more
      throw e;
    }
  };
  const saved: Promise<void> = Promise.allSettled([saving.get(path)]).then(replace)
    .finally(() => { if (saving.get(path) === saved) saving.delete(path); });
  saving.set(path, saved);
  return saved;
}

/** Once no file of `saveAt` is being written, for the quit. */
export const savesDone = (): Promise<unknown> => Promise.allSettled([...saving.values()]);

/** Throws `e`, why a rename failed, unless the file (or one in the directory) is held and another of 5 tries 100 ms apart is left: on
 *  Windows a virus scanner or indexer can hold a file just written for a moment (as Chromium's ImportantFileWriter retries its
 *  ReplaceFile). */
function throwUnlessHeld(e: unknown, attempt: number): void {
  const code = (e as NodeJS.ErrnoException).code;
  if (attempt === 5 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw e;
}

function renameRetrying(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      throwUnlessHeld(e, attempt);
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

/** Whether it was written; a failure goes to `log`. */
export function writeJson(path: string, value: unknown, log: (line: string) => void): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeAtomic(path, JSON.stringify(value), 0o600);
    return true;
  } catch (e) {
    log(`write_failed ${path} ${errorText(e)}`);
    return false;
  }
}
