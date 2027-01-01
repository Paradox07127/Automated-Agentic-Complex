// The log files 诊断's 日志 tab reads (`logs.*`), and their lines as time, level, text and continuation lines. The page names a
// source by id, never by path.
import type { LogLevel, LogLine, LogSourceId } from '../../../../protocol/ui-bridge/shell.mts';

/** `dir`: `support` is `<support dir>/logs`, `web` the pages' logs dir (log.ts `webLogs`), `agentd` agentd's state dir
 *  (config.ts `agentdStateDir`), whose voice engines' stdout and stderr are `voiceBreeze`, `voice` (gsv_server) and
 *  `voiceText` (its text sidecar). */
export const LOG_SOURCES: ReadonlyArray<{ id: LogSourceId; file: string; dir: 'support' | 'web' | 'agentd' }> = [
  { id: 'agentd', file: 'agentd.log', dir: 'support' },
  { id: 'companion', file: 'companion.log', dir: 'support' },
  { id: 'avatar', file: 'avatar.log', dir: 'support' },
  { id: 'helper', file: 'helper.log', dir: 'support' },
  { id: 'services', file: 'services.log', dir: 'support' },
  { id: 'voiceBreeze', file: 'breeze_cpp/logs/server.out', dir: 'agentd' },
  { id: 'voice', file: 'gsv_cpp/logs/server.out', dir: 'agentd' },
  { id: 'voiceText', file: 'gsv_cpp/logs/sidecar.out', dir: 'agentd' },
  { id: 'ui', file: 'ui.log', dir: 'web' },
];

export const isLogSource = (v: unknown): v is LogSourceId => LOG_SOURCES.some((s) => s.id === v);

/** The error records (common/error-record.ts) of the shell and of agentd, in `<support dir>/logs`. */
export const ERROR_FILES = { shell: 'error.jsonl', agentd: 'agentd-error.jsonl' } as const;

/** A traceback, JSON block or stack keeps at most this many continuation lines. */
const MAX_MORE = 200;

/** One line of a file and its byte offset, without the line break. */
export interface RawLine { off: number; text: string }

const ISO = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})) (?:pid=\d+ )?(.*)$/;
// NSLog: local time, then `Process[pid:tid] `.
const NSLOG = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3}) \S+\[\d+:[0-9a-fx]+\] (.*)$/;
/** The line of a traceback's exception: its class, then its message if it has one. */
const EXCEPTION = /^[A-Za-z_][\w.]*(?::|$)/;
const TURN = /\b(?:turn_id|trace_id)=([\w-]+)/;
// Successful operations can report an explicit empty failure field. Ignore only that field
// for classification: a different operation on the same line may still have failed.
const NO_ERROR = /\b(?:error|failed)=none(?=\s|$)/gi;

/** The levels of Python's logging, which begin agentd's own lines. */
const PYTHON_LEVELS: Record<string, LogLevel> = { DEBUG: 'dbg', INFO: 'info', WARNING: 'warn', ERROR: 'err', CRITICAL: 'err' };

function childLevel(text: string): LogLevel {
  const named = PYTHON_LEVELS[/^[A-Z]+\b/.exec(text)?.[0] ?? ''];
  if (named) return named;
  if (/^(Traceback|[\w.]*(Error|Exception))\b/.test(text) || /\b(failed|error)\b/i.test(text)) return 'err';
  if (/\bwarn(ing)?\b|\bretry|timed out|backoff/i.test(text)) return 'warn';
  return 'info';
}

/** companion.log has no level field: an error line says so in words (`=failed(`, `… failed:`, `KILL`), or carries a non-2xx `status=`. */
function companionLevel(text: string): LogLevel {
  text = text.replace(NO_ERROR, '');
  if (/\bretry/i.test(text)) return 'warn';
  if (text.includes('closed(quit) child=')) return 'info';
  const exit = /exit child=\w+ (status|signal)=(\d+)/.exec(text);
  if (exit) return exit[1] === 'status' && exit[2] === '0' ? 'info' : 'err';
  if (/fail|error|unreadable|timed out|bad_|kill|=backoff\(/i.test(text)) return 'err';
  const status = Number(/status=(\d+)/.exec(text)?.[1] ?? 200);
  if (status < 200 || status >= 300) return 'err';
  return /\bwarn(ing)?\b|not granted|refused|rejected|denied/i.test(text) ? 'warn' : 'info';
}

function avatarLevel(text: string): LogLevel {
  text = text.replace(NO_ERROR, '');
  if (/\berror\b|\bfailed\b/i.test(text)) return 'err';
  if (/exceeded|dropped|\bwarn/i.test(text)) return 'warn';
  // The renderer's frame-rate samples come every few seconds.
  if (/\bfps(_caps)?\b|\bp95=/.test(text)) return 'dbg';
  return 'info';
}

// The voice engines print no time and no level; gsv_server's failures also read CRASH, exception, std::terminate.
function voiceLevel(text: string): LogLevel {
  return /\bCRASH\b|exception|std::terminate/i.test(text) ? 'err' : childLevel(text);
}

const LEVELS: Partial<Record<LogSourceId, (text: string) => LogLevel>> = { companion: companionLevel, avatar: avatarLevel, voiceBreeze: voiceLevel, voice: voiceLevel, voiceText: voiceLevel };

/** `rows` of one source in file order; `fallback` is the time of a leading line that has none. */
export function parseLog(source: LogSourceId, rows: readonly RawLine[], fallback: number | null): LogLine[] {
  const out: LogLine[] = [];
  let at = fallback;
  let traceback = false;
  const push = (off: number, own: number | null, level: LogLevel, text: string, more: string[] = []) => {
    if (own !== null) at = own;
    out.push({ source, off, at, level, text, more, turn: TURN.exec(text)?.[1] ?? null });
  };
  // A continuation line that opens a read starts an entry of its own.
  const attach = (off: number, text: string) => {
    const last = out[out.length - 1];
    if (!last) push(off, null, 'info', text);
    else if (last.more.length < MAX_MORE) last.more.push(text);
  };
  for (const { off, text: line } of rows) {
    if (line.trim() === '') continue;
    if (source === 'ui') {
      const [time = '', , page = '', message, stack = ''] = line.split('\t');
      const t = Date.parse(time);
      if (message === undefined || Number.isNaN(t)) {
        attach(off, line);
        continue;
      }
      push(off, t, message.startsWith('info: ') ? 'info' : 'err', `${page} · ${message}`, stack.split('\\n').filter((x) => x !== '').slice(0, MAX_MORE));
      continue;
    }
    const level = LEVELS[source] ?? childLevel;
    const ns = source === 'avatar' ? NSLOG.exec(line) : null;
    if (ns) {
      const [y, mo, d, h, mi, s, ms] = ns.slice(1, 8).map(Number);
      push(off, new Date(y!, mo! - 1, d, h, mi, s, ms).getTime(), level(ns[8]!), ns[8]!);
      continue;
    }
    const m = ISO.exec(line), own = m && Date.parse(m[1]!), bare = m ? m[2]! : line;
    // A stack, JSON block or traceback goes on; the exception's own line ends a traceback.
    const nested = source === 'avatar' ? /^[\s{}[\]]/.test(line) : /^\s/.test(bare);
    if (out.length > 0 && (nested || (traceback && EXCEPTION.test(bare)))) {
      if (own !== null) at = own;
      attach(off, bare);
      if (!nested) traceback = false;
      continue;
    }
    traceback = bare.startsWith('Traceback');
    push(off, own, level(bare), bare);
  }
  return out;
}
