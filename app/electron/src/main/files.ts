// Whole-file writes the shell's readers never see half done.
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** Writes `text` to a new temporary file beside `path`, syncs it to disk and renames it over `path`; `mode` is the new file's. */
export function writeAtomic(path: string, text: string, mode?: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  // Whatever an earlier process left at this name goes first; `wx` then refuses anything put back in between.
  rmSync(temp, { force: true });
  const fd = openSync(temp, 'wx', mode);
  let closed = false;
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
    renameRetrying(temp, path);
  } catch (e) {
    if (!closed) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    try { rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ }
    throw e;
  }
}

/** `renameSync`, tried up to 5 times 100 ms apart while the file (or one in the directory) is held: on Windows a virus scanner or
 *  indexer can hold a file just written for a moment (as Chromium's ImportantFileWriter retries its ReplaceFile). */
export function renameRetrying(from: string, to: string): void {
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
