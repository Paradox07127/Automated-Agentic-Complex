// Whole-file writes the shell's readers never see half done.
import { renameSync, rmSync, writeFileSync } from 'node:fs';

/** Writes `text` to a new temporary file beside `path` and renames it over `path`; `mode` is the new file's. */
export function writeAtomic(path: string, text: string, mode?: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  // Whatever an earlier process left at this name goes first; `wx` then refuses anything put back in between.
  rmSync(temp, { force: true });
  writeFileSync(temp, text, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
  renameSync(temp, path);
}
