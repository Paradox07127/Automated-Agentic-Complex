// `logs.*`: 诊断's 日志 tab and 错误 panel over the fixed files of common/log-line.ts.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { parseJson } from '../../common/json.ts';
import { ERROR_FILES, isLogSource, LOG_SOURCES, logSources, parseLog, type RawLine } from '../../common/log-line.ts';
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

/** `start`..`end` of the file as lines that end in a line break; `skipFirst` drops the partial line a mid-file start lands in. */
function readLines(path: string, start: number, end: number, skipFirst: boolean): { rows: RawLine[]; next: number } {
  let buf = Buffer.alloc(end - start);
  const fd = openSync(path, 'r');
  try {
    buf = buf.subarray(0, readSync(fd, buf, 0, buf.length, start));
  } finally {
    closeSync(fd);
  }
  const rows: RawLine[] = [];
  let from = skipFirst ? buf.indexOf(0x0a) + 1 || buf.length : 0;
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
  const st = statFile(path);
  if (!st) return '';
  const start = Math.max(0, st.size - bytes);
  return readLines(path, start, st.size, start > 0).rows.map((r) => `${r.text}\n`).join('');
}

export function logsOps(ctx: OpsContext): PageOps {
  const supportDir = () => {
    const support = ctx.config.supportDir;
    if (support === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.noSupportDir'));
    return support;
  };
  const pathOf = (support: string, { id, dir, file }: (typeof LOG_SOURCES)[number]): string =>
    dir === 'agentd' ? join(ctx.config.agentdStateDir!, file) : logPath(support, id);
  return {
    'logs.sources': () => {
      const support = supportDir();
      return {
        dirs: { support: join(support, 'logs'), web: webLogs(support) },
        sources: logSources(ctx.platform).map((s) => logInfo(s, statFile(pathOf(support, s)))),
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
        const source = LOG_SOURCES.find((s) => s.id === id)!, path = pathOf(support, source), st = statFile(path);
        sources?.push(logInfo(source, st));
        const size = st?.size ?? 0, asked = after[id] as number | undefined, tail = asked === undefined;
        // A file shorter than the cursor was rotated or emptied: read the new one from its start.
        const from = tail || asked > size ? 0 : asked;
        const start = Math.max(from, size - budget);
        if (start > from) truncated.push(id);
        if (start >= size) {
          cursor[id] = size;
          continue;
        }
        const got = readLines(path, start, size, start > from), parsed = parseLog(id, got.rows, tail ? null : Date.now());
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
      const records = (Object.entries(ERROR_FILES) as [ErrorRow['source'], string][]).flatMap(([source, file]) =>
        readTail(join(dir, file), MAX_BYTES / 2).split('\n').slice(-MAX_ERROR_RECORDS).reverse().flatMap((line) => {
          const r = asObject(parseJson(line)), at = Date.parse(String(r?.t));
          if (r === null || Number.isNaN(at)) return [];
          const { component, code, message, detail = null, turn_id = null, trace_id = null, req = null, count = 1 } = r as unknown as ErrorRow;
          return [{ source, at, component, code, message, detail, turn_id, trace_id, req, count }];
        }));
      return { records: records.sort((a, b) => b.at - a.at) };
    },
  };
}
