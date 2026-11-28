// Whole-file writes the shell's readers never see half done.
import { renameSync, writeFileSync } from 'node:fs';

/** Writes `text` to a temporary file beside `path` and renames it over `path`; `mode` is the new file's. */
export function writeAtomic(path: string, text: string, mode?: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, mode === undefined ? undefined : { mode });
  renameSync(temp, path);
}
