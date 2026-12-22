// `logs.sources` and `logs.read`: 诊断's 日志 tab. Read-only, the fixed files of common/log-line.ts, and the
// lines go to that page only; one read returns at most MAX_LINES lines out of at most MAX_BYTES of the files.
// `logs.errors`: 诊断's 错误 panel, the same way over error.jsonl and agentd-error.jsonl.
import { closeSync, openSync, readSync, type Stats, statSync } from 'node:fs';
import { join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { ERROR_FILES, isLogSource, LOG_SOURCES, logSources, parseLog, type RawLine } from '../../common/log-line.ts';
import { logPath, webLogs } from '../log.ts';
import type { Ops, OpsContext } from './context.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import type { LogLine, LogSourceId } from '../../../../../protocol/ui-bridge/shell.mts';

export const MAX_LINES = 1000;
const MAX_BYTES = 2 * 1024 * 1024;
/** Lines `logs.errors` reads from the end of each error file. */
const MAX_ERROR_RECORDS = 500;

function logInfo(source: (typeof LOG_SOURCES)[number], stat: Stats | undefined) {
  const file = stat?.isFile() ? stat : null;
  return { id: source.id, file: source.file, bytes: file?.size ?? 0, mtime: file?.mtimeMs ?? null, exists: file !== null };
}

/** `start`..`end` of the file as lines that end in a line break; `skipFirst` drops the partial line a mid-file start lands in. */
function readLines(path: string, start: number, end: number, skipFirst: boolean): { rows: RawLine[]; next: number } {
  const buf = Buffer.alloc(end - start);
  const fd = openSync(path, 'r');
  try {
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
  } finally {
    closeSync(fd);
  }
  const rows: RawLine[] = [];
  let from = 0;
  if (skipFirst) {
    const nl = buf.indexOf(0x0a);
    from = nl < 0 ? buf.length : nl + 1;
  }
  for (let nl = buf.indexOf(0x0a, from); nl >= 0; nl = buf.indexOf(0x0a, from)) {
    const cut = nl > from && buf[nl - 1] === 0x0d ? nl - 1 : nl;
    rows.push({ off: start + from, text: buf.toString('utf8', from, cut) });
    from = nl + 1;
  }
  // An unfinished last line waits for the next read.
  return { rows, next: start + from };
}

/** The whole lines in the file's last `bytes`; '' without the file. */
export function readTail(path: string, bytes: number): string {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st?.isFile()) return '';
  const start = Math.max(0, st.size - bytes);
  return readLines(path, start, st.size, start > 0).rows.map((r) => `${r.text}\n`).join('');
}

export function logsOps(ctx: OpsContext): Ops {
  const supportDir = () => {
    const support = ctx.config.supportDir;
    if (support === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.noSupportDir'));
    return support;
  };
  // An `agentd` source has no file without agentd's state dir.
  const pathOf = (support: string, id: LogSourceId): string | null => {
    const source = LOG_SOURCES.find((s) => s.id === id)!;
    if (source.dir !== 'agentd') return logPath(support, id);
    const state = ctx.config.agentdStateDir;
    return state ? join(state, source.file) : null;
  };
  const statOf = (path: string | null) => (path === null ? undefined : statSync(path, { throwIfNoEntry: false }));
  return {
    'logs.sources': () => {
      const support = supportDir();
      return {
        dirs: { support: join(support, 'logs'), web: webLogs(support) },
        sources: logSources(ctx.platform).map((s) => logInfo(s, statOf(pathOf(support, s.id)))),
      };
    },
    // `after` holds the cursor a source's last read returned: lines written since; without one, the file's last lines.
    'logs.read': ([req]) => {
      const r = (asObject(req) ?? {}) as { sources?: unknown; after?: unknown; includeSources?: unknown };
      if (!Array.isArray(r.sources) || r.sources.length === 0 || !r.sources.every(isLogSource)) throw new BridgeFailure('invalid_args', 'sources');
      const after = asObject(r.after) ?? {};
      if (Object.entries(after).some(([k, v]) => !isLogSource(k) || !Number.isSafeInteger(v) || (v as number) < 0)) throw new BridgeFailure('invalid_args', 'after');
      const ids = [...new Set(r.sources as LogSourceId[])];
      const support = supportDir();
      const budget = Math.floor(MAX_BYTES / ids.length), share = Math.floor(MAX_LINES / ids.length);
      const cursor: Partial<Record<LogSourceId, number>> = {}, truncated: LogSourceId[] = [];
      const lines: LogLine[] = [], read: { id: LogSourceId; lines: LogLine[]; next: number }[] = [];
      const sources = r.includeSources === true ? [] as ReturnType<typeof logInfo>[] : null;
      for (const id of ids) {
        const path = pathOf(support, id);
        const st = statOf(path);
        if (sources) sources.push(logInfo(LOG_SOURCES.find((source) => source.id === id)!, st));
        if (path === null || !st?.isFile()) {
          cursor[id] = 0;
          continue;
        }
        const size = st.size;
        const asked = after[id] as number | undefined;
        // A file shorter than the cursor was rotated or emptied: read the new one from its start.
        const from = asked === undefined ? size : asked > size ? 0 : asked;
        const tail = asked === undefined;
        const start = tail ? Math.max(0, size - budget) : Math.max(from, size - budget);
        if (start > 0 && (tail || start > from)) truncated.push(id);
        if (start >= size) {
          cursor[id] = asked === undefined || asked > size ? size : asked;
          continue;
        }
        const got = readLines(path, start, size, tail ? start > 0 : start > from);
        const parsed = parseLog(id, got.rows, tail ? null : Date.now());
        read.push({ id, lines: tail ? parsed.slice(-share) : parsed, next: got.next });
        lines.push(...read.at(-1)!.lines);
      }
      lines.sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity));
      // The oldest MAX_LINES go out; each cursor ends at its source's last line sent, so the next read returns the rest.
      const out = lines.slice(0, MAX_LINES), sent = new Set(out);
      for (const r of read) {
        const last = r.lines.findLastIndex((l) => sent.has(l));
        cursor[r.id] = last + 1 < r.lines.length ? r.lines[last + 1]!.off : r.next;
        if (last > 0 && r.lines.slice(0, last).some((l) => !sent.has(l)) && !truncated.includes(r.id)) truncated.push(r.id);
      }
      return { lines: out, cursor, truncated, ...(sources && { sources }) };
    },
    // 诊断's 错误: the last records of the shell's and agentd's error files (common/error-record.ts), newest first.
    'logs.errors': () => {
      const dir = join(supportDir(), 'logs');
      const text = (v: unknown) => (typeof v === 'string' ? v : null);
      const records = Object.entries(ERROR_FILES).flatMap(([source, file]) => {
        const path = join(dir, file);
        const st = statSync(path, { throwIfNoEntry: false });
        if (!st?.isFile() || st.size === 0) return [];
        const start = Math.max(0, st.size - MAX_BYTES / 2);
        return readLines(path, start, st.size, start > 0).rows.slice(-MAX_ERROR_RECORDS).reverse().flatMap((row) => {
          let r: unknown;
          try {
            r = JSON.parse(row.text);
          } catch {
            return [];
          }
          if (typeof r !== 'object' || r === null) return [];
          const { t, component, code, message, detail, turn_id, trace_id, req, count } = r as Record<string, unknown>;
          const at = typeof t === 'string' ? Date.parse(t) : NaN;
          if (Number.isNaN(at) || typeof component !== 'string' || typeof code !== 'string' || typeof message !== 'string') return [];
          return [{ source, at, component, code, message, detail: text(detail), turn_id: text(turn_id), trace_id: text(trace_id), req: text(req),
            count: Number.isSafeInteger(count) && (count as number) > 0 ? (count as number) : 1 }];
        });
      });
      return { records: records.sort((a, b) => b.at - a.at) };
    },
  };
}
