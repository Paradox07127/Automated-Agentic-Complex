// Whole-file writes the shell's readers never see half done.
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** Writes `text` to a new temporary file beside `path`, syncs it to disk and renames it over `path`; `mode` is the new file's. */
export function writeAtomic(path: string, text: string, mode?: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  // Whatever an earlier process left at this name goes first; `wx` then refuses anything put back in between.
  rmSync(temp, { force: true });
  const fd = openSync(temp, 'wx', mode);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}
