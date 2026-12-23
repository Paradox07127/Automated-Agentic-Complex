import type { AppInfo } from '../../bridge/appInfo';
import { localMidnight } from '../../domain';
import { isoWithOffset } from '../../domain/units';
import i18next from '../../i18n';
import { levelName, logName } from './useLogs';
import type { LogLine } from '../../../../protocol/ui-bridge/shell.mts';

const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{1,}/gi;
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const API_KEY = /\b(?:sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[a-zA-Z]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16}|AGE-SECRET-KEY-1[0-9A-Z]+|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{30,})\b/g;
// The name may be quoted (JSON, Python dict); a quoted value is taken up to its closing quote, past escaped quotes.
const NAMED_SECRET = /(api[_-]?key|x-api-key|token|secret|password)(["']?\s*[:=]\s*)(?:(["'])(?:\\.|(?!\3)[^\\\r\n])*\3|\S+)/gi;
// A home component followed by a separator is taken whole (spaces and apostrophes too); one without stops at the old set.
const MAC_HOME = /\/Users\/(?:[^/\\\r\n"`<>|:]*[^/\\\s"`<>|:](?=[/\\])|[^/\s'"`<>|:\\,;)\]]+)/g;
const WIN_HOME_BS = /\b([A-Za-z]:\\+Users\\+)(?:[^/\\\r\n"`<>|:]*[^/\\\s"`<>|:](?=[/\\])|[^\\/\s'"`<>|:,;)\]]+)/gi;
const WIN_HOME_FS = /\b([A-Za-z]:\/Users\/)(?:[^/\\\r\n"`<>|:]*[^/\\\s"`<>|:](?=[/\\])|[^\\/\s'"`<>|:,;)\]]+)/gi;

function redactLogText(text: string): string {
  return text
    .replace(BEARER, '$1[REDACTED]')
    .replace(JWT, '[REDACTED]')
    .replace(API_KEY, '[REDACTED]')
    .replace(NAMED_SECRET, '$1$2$3[REDACTED]$3')
    .replace(MAC_HOME, '/Users/<user>')
    .replace(WIN_HOME_BS, '$1<user>')
    .replace(WIN_HOME_FS, '$1<user>');
}

const buildOf = (i: AppInfo) => (i.source === 'dev' ? `dev ${i.devCommit.slice(0, 9)}${i.devDirty ? ' dirty' : ''}` : i.buildGit);

const sameDay = (a: number | null, b: number | null) => (a == null || b == null ? a === b : localMidnight(a) === localMidnight(b));

export function foldRun(lines: readonly LogLine[], i: number): number {
  const l = lines[i]!;
  const more = l.more.join('\n');
  let n = 1;
  for (let x = lines[i + 1]; x && x.source === l.source && x.level === l.level && x.text === l.text && x.more.join('\n') === more && sameDay(x.at, l.at); x = lines[i + n]) n += 1;
  return n;
}

/** One block per line; lines that fold into one block with ×N carry the last one's time, as the list shows them. */
export function logReport(lines: readonly LogLine[], info: AppInfo | null): string {
  const out: string[] = [];
  if (info) out.push(`Agentic Complex ${info.version} │ ${buildOf(info)} │ ${info.os}`);
  out.push(i18next.t('trace:logs.reportHead', { count: lines.length }));
  let no = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const times = foldRun(lines, i);
    i += times - 1;
    const l = lines[i]!;
    no += 1;
    out.push(
      '',
      `#${no} ${l.at != null ? isoWithOffset(l.at) : '—'} │ ${levelName(l.level)} │ ${logName(l.source)} (${l.source})${times > 1 ? ` │ ×${times}` : ''}`,
      l.text,
      ...l.more,
    );
  }
  return redactLogText(out.join('\n'));
}
