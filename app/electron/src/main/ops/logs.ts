// `logs.*`: 诊断's 日志 tab and 错误 panel over the fixed files of common/log-line.ts.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { BridgeFailure } from '../../common/bridge.ts';
import { parseJson } from '../../common/json.ts';
import { ERROR_FILES, isLogSource, LOG_SOURCES, parseLog, type RawLine } from '../../common/log-line.ts';
import { logPath, webLogs } from '../log.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import type { PageOps, OpsContext } from './context.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import type { LogLine, LogSourceId } from '../../../../../protocol/ui-bridge/shell.mts';

/** What one read returns, and reads of the files, at most. */
export const MAX_LINES = 1000;
const MAX_BYTES = 2 * 1024 * 1024;
/** Lines `logs.errors` reads from the end of each error file. */
const MAX_ERROR_RECORDS = 500;

type ErrorRow = OpAnswer<'logs.errors'>['records'][number];

/** A regular file's size and mtime; undefined without one. */
function statFile(path: string) {
  const st = statSync(path, { throwIfNoEntry: false });
  return st?.isFile() ? st : undefined;
}

const logInfo = (source: (typeof LOG_SOURCES)[number], file: ReturnType<typeof statFile>) =>
  ({ id: source.id, file: source.file, bytes: file?.size ?? 0, mtime: file?.mtimeMs ?? null, exists: file !== undefined });

function readBytes(path: string, start: number, end: number): Buffer {
  const buf = Buffer.alloc(end - start);
  const fd = openSync(path, 'r');
  try {
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, start));
  } finally {
    closeSync(fd);
  }
}

// In-place rotation keeps the inode. Compare a short overlap at the previous end when a
// changed file has already grown back. Keep no log text between polls.
const OVERLAP = 64;
type Seen = { file: NonNullable<ReturnType<typeof statFile>>; overlap: number };

function continued(path: string, st: Seen['file'], last: Seen): boolean {
  const prev = last.file;
  if (st.dev !== prev.dev || st.ino !== prev.ino || st.birthtimeMs !== prev.birthtimeMs || st.size < prev.size) return false;
  if (st.size === prev.size && st.mtimeMs === prev.mtimeMs) return true;
  return crc32(readBytes(path, Math.max(0, prev.size - OVERLAP), prev.size)) === last.overlap;
}

/** Whole lines of this range. At a byte limit, the preceding byte may be the newline before a complete first line. */
function readLines(path: string, start: number, end: number, skipFirst: boolean) {
  if (skipFirst) start -= 1;
  const base = Math.max(0, Math.min(start, end - OVERLAP));
  const bytes = readBytes(path, base, end), buf = bytes.subarray(start - base);
  const rows: RawLine[] = [];
  let from = skipFirst ? buf.indexOf(0x0a) + 1 || buf.length : 0;
  for (let nl = buf.indexOf(0x0a, from); nl >= 0; nl = buf.indexOf(0x0a, from)) {
    const cut = nl > from && buf[nl - 1] === 0x0d ? nl - 1 : nl;
    rows.push({ off: start + from, text: buf.toString('utf8', from, cut) });
    from = nl + 1;
  }
  // An unfinished last line waits for the next read.
  return { rows, next: start + from, tail: bytes.subarray(-OVERLAP) };
}

/** The whole lines in the file's last `bytes`; '' without the file. */
export function readTail(path: string, bytes: number): string {
  const st = statFile(path);
  if (!st) return '';
  const start = Math.max(0, st.size - bytes);
  return readLines(path, start, st.size, start > 0).rows.map((r) => `${r.text}\n`).join('');
}

export function sourcePath({ supportDir, agentdStateDir }: OpsContext['config'], { id, dir, file }: (typeof LOG_SOURCES)[number]): string {
  return dir === 'agentd' ? join(agentdStateDir, file) : logPath(supportDir, id);
}

export function logsOps(ctx: OpsContext): PageOps {
  const { supportDir } = ctx.config;
  let ends = new Map<LogSourceId, Seen>();
  return {
    'logs.sources': () => ({
      dirs: { support: join(supportDir, 'logs'), web: webLogs(supportDir) },
      sources: LOG_SOURCES.map((s) => logInfo(s, statFile(sourcePath(ctx.config, s)))),
    }),
    // `after` holds the cursor a source's last read returned: lines written since; without one, the file's last lines.
    'logs.read': ([req]) => {
      const r = (asObject(req) ?? {}) as { sources?: unknown; after?: unknown; includeSources?: unknown };
      if (!Array.isArray(r.sources) || r.sources.length === 0 || !r.sources.every(isLogSource)) throw new BridgeFailure('invalid_args', 'sources');
      const after = asObject(r.after) ?? {};
      if (Object.entries(after).some(([k, v]) => !isLogSource(k) || !Number.isSafeInteger(v) || (v as number) < 0)) throw new BridgeFailure('invalid_args', 'after');
      const ids = [...new Set(r.sources as LogSourceId[])];
      const budget = Math.floor(MAX_BYTES / ids.length), share = Math.floor(MAX_LINES / ids.length);
      const cursor: Partial<Record<LogSourceId, number>> = {}, truncated: LogSourceId[] = [];
      const lines: LogLine[] = [], read: { id: LogSourceId; lines: LogLine[]; pos: number; next: number }[] = [];
      const sources = r.includeSources === true ? [] as ReturnType<typeof logInfo>[] : null;
      const observed = new Map(ends); // publish only if the entire multi-source read succeeds
      for (const id of ids) {
        const source = LOG_SOURCES.find((s) => s.id === id)!, path = sourcePath(ctx.config, source), st = statFile(path);
        sources?.push(logInfo(source, st));
        const size = st?.size ?? 0, asked = after[id] as number | undefined, tail = asked === undefined;
        const last = ends.get(id);
        const from = tail || asked > size || (asked > 0 && st && last && !continued(path, st, last)) ? 0 : asked;
        const start = Math.max(from, size - budget);
        if (!st || start >= size) {
          if (!size) observed.delete(id);
          cursor[id] = size;
          continue;
        }
        const got = readLines(path, start, size, start > from), parsed = parseLog(id, got.rows, tail ? null : Date.now());
        observed.set(id, { file: st, overlap: crc32(got.tail) });
        if (start > from || (tail && parsed.length > share)) truncated.push(id);
        read.push({ id, lines: tail ? parsed.slice(-share) : parsed, pos: 0, next: got.next });
      }
      // Take a contiguous prefix from each file. Clocks can go backwards, so sorting before pagination
      // would advance a byte cursor past lines that were never sent.
      const time = (line: LogLine) => line.at ?? -Infinity;
      while (lines.length < MAX_LINES) {
        let first: (typeof read)[number] | undefined;
        for (const r of read) {
          const head = r.lines[r.pos];
          if (head && (!first || time(head) < time(first.lines[first.pos]!))) first = r;
        }
        if (!first) break;
        lines.push(first.lines[first.pos++]!);
      }
      for (const r of read) cursor[r.id] = r.lines[r.pos]?.off ?? r.next;
      lines.sort((a, b) => time(a) - time(b));
      ends = observed;
      return { lines, cursor, truncated, ...(sources && { sources }) };
    },
    // 诊断's 错误: the last records of the shell's and agentd's error files (common/error-record.ts), newest first.
    'logs.errors': () => {
      const dir = join(supportDir, 'logs');
      const records = (Object.entries(ERROR_FILES) as [ErrorRow['source'], string][]).flatMap(([source, file]) =>
        readTail(join(dir, file), MAX_BYTES / 2).split('\n').slice(-MAX_ERROR_RECORDS - 1, -1).reverse().flatMap((line) => {
          const r = asObject(parseJson(line)), at = Date.parse(String(r?.t));
          if (r === null || Number.isNaN(at)) return [];
          const { component, code, message, detail = null, turn_id = null, trace_id = null, req = null, count = 1 } = r as unknown as ErrorRow;
          return [{ source, at, component, code, message, detail, turn_id, trace_id, req, count }];
        }));
      return { records: records.sort((a, b) => b.at - a.at) };
    },
  };
}
