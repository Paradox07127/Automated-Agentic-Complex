// Whole-file writes the shell's readers never see half done.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';

/** Writes `text` to a new temporary file beside `path`, syncs it to disk and renames it over `path`; `mode` is the new file's. */
export function writeAtomic(path: string, text: string, mode?: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  // Whatever an earlier process left at this name goes first; `wx` then refuses anything put back in between.
  rmSync(temp, { force: true });
  const fd = openSync(temp, 'wx', mode);
  try {
    try {
      writeFileSync(fd, text);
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

/** `path`'s JSON as `decode` reads it, null for none and while it cannot be read. */
export function readJson<T>(path: string, decode: (v: unknown) => T | null, log: (line: string) => void): T | null {
  try {
    return readForChange(path, decode, log);
  } catch (e) {
    log(`unreadable not read ${path}: ${errorText(e)}`);
    return null;
  }
}

/** `path`'s JSON as `decode` reads it, null for none; throws while it cannot be read. A file `decode` does not take moves to
 *  `<path>.unreadable`, so the next save does not write over it. */
export function readForChange<T>(path: string, decode: (v: unknown) => T | null, log: (line: string) => void): T | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const v = decode(JSON.parse(text));
    if (v !== null) return v;
  } catch { /* moved below */ }
  try {
    renameSync(path, `${path}.unreadable`);
    log(`unreadable moved ${path} to ${path}.unreadable`);
  } catch (e) {
    log(`unreadable not moved ${path}: ${errorText(e)}`);
  }
  return null;
}

export function writeJson(path: string, value: unknown, log: (line: string) => void): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeAtomic(path, JSON.stringify(value));
  } catch (e) {
    log(`write_failed ${path} ${errorText(e)}`);
  }
}
