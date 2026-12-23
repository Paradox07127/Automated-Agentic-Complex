// The log files 诊断's 日志 tab reads (`logs.*`), and their lines as time, level, text and continuation lines. The page names a
// source by id, never by path.
import type { LogLevel, LogLine, LogSourceId, ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import { parseJson } from './json.ts';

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
  { id: 'motion', file: 'motion.jsonl', dir: 'support' },
];

/** The Windows renderer writes no motion journal. */
export const logSources = (platform: ShellPlatform) => LOG_SOURCES.filter((s) => s.id !== 'motion' || platform !== 'windows');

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
const EXCEPTION = /^[A-Za-z_][\w.]*(Error|Exception|Interrupt|Exit)\b/;
const TURN = /\b(?:turn_id|trace_id)=([\w-]+)/;

/** agentd.log is agentd's stdout and stderr: Python tracebacks and their exception lines, each perhaps prefixed with
 *  `<ISO time> pid=<n> `. */
function isAgentdError(line: string): boolean {
  const bare = line.replace(/^\S+ pid=\d+ /, '');
  return bare.startsWith('Traceback') || /^[A-Za-z_][\w.]*(Error|Exception)\b/.test(bare);
}

function childLevel(text: string): LogLevel {
  if (/^DEBUG\b/.test(text)) return 'dbg';
  if (isAgentdError(text) || /\b(failed|error)\b/i.test(text)) return 'err';
  if (/\bwarn(ing)?\b|\bretry|timed out|backoff/i.test(text)) return 'warn';
  return 'info';
}

/** companion.log has no level field: an error line says so in words (`=failed(`, `… failed:`, `KILL`), or carries a non-2xx `status=`. */
function companionLevel(text: string): LogLevel {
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

function motionText(raw: string): { at: number | null; text: string } {
  const r = asObject(parseJson(raw)) ?? {};
  const parts = [r.activity, r.from && r.to && `${r.from} → ${r.to}`, typeof r.duration === 'number' && `${r.duration.toFixed(2)} s`].filter(Boolean);
  return { at: typeof r.at_ms === 'number' ? r.at_ms : null, text: parts.join(' · ') || raw };
}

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
    if (source === 'motion') {
      const m = motionText(line);
      push(off, m.at, 'dbg', m.text);
      continue;
    }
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
