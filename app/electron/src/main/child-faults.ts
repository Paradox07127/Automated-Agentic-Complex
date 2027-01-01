// The errors the renderer and the platform helper went on after, which they log as `fault <part> <unix seconds>: <error>`, as error
// records. Their logs are read when asked, not followed.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { memoryCause } from '../../../../protocol/errors/fault.ts';
import { flushCounts, logPath, recordError } from './log.ts';

const SOURCES = [['avatar', 'host'], ['helper', 'helper']] as const;
/** The Windows renderer puts the time before each line. */
const FAULT = /^(?:\[ *[\d.]+\] )?fault ([a-z]\w*(?:\.\w+)+) (\d{1,12}): (.*)$/;
const MOST_BYTES = 8 << 20;

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** The whole lines of `path` from byte `from` on, the last MOST_BYTES of them, and where they end. */
function linesFrom(path: string, from: number): { lines: string[]; end: number } {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return { lines: [], end: 0 };
  }
  try {
    const size = fstatSync(fd).size, start = Math.max(from, size - MOST_BYTES), chunk = Buffer.alloc(Math.max(0, size - start));
    const read = chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, start)), whole = read.lastIndexOf(10) + 1;
    return { lines: read.subarray(0, whole).toString('utf8').split(/\r?\n/), end: start + whole };
  } finally {
    closeSync(fd);
  }
}

export class ChildFaults {
  private readonly supportDir: string;
  private readonly read = new Map<string, number>();

  /** From here on: what is in the logs already belongs to an earlier run. */
  constructor(supportDir: string) {
    this.supportDir = supportDir;
    for (const [id] of SOURCES) this.read.set(id, sizeOf(logPath(supportDir, id)));
  }

  /** Records what was logged since the last call. */
  collect(): void {
    for (const [id, component] of SOURCES) {
      const path = logPath(this.supportDir, id), from = this.read.get(id)!;
      // Emptied since, with what it held in `.1` (log.ts rotateFile).
      const moved = sizeOf(path) < from, { lines, end } = linesFrom(path, moved ? 0 : from);
      this.read.set(id, end);
      for (const line of moved ? [...linesFrom(`${path}.1`, from).lines, ...lines] : lines) {
        const [, part, at, detail] = FAULT.exec(line) ?? [];
        if (part === undefined) continue;
        recordError(this.supportDir, { component, code: 'part_failed', message: part, detail, req: part, at: Number(at) * 1000, fault: { cause: memoryCause(detail!) ?? 'internal' } });
      }
    }
    flushCounts();
  }
}
