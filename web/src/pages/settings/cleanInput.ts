import type { ClipboardEvent } from 'react';
import { isLocalNetwork } from '../../../../protocol/ui-bridge/services.mts';

/** Format/zero-width chars copied from web pages, docs, and chats; never control chars (\x00, \r, \n, \t). */
export const INVISIBLE_CHARS = /[\ufeff\u200b\u200c\u200d\u2060\u00ad\u200e\u200f]/g;

const QUOTES: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
];
const ANGLE: readonly [string, string] = ['<', '>'];

const BEARER = /^(?:authorization\s*[:=]\s*)?bearer\s+(.+)$/i;
const SHELL_EXPORT = /^(?:export|set)\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)$/i;
const KEY_LABEL = /^(?:x-)?(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|token)\s*[:=]\s*(.+)$/i;
/** Uppercase name containing an underscore avoids matching base64 values ending with `=`. */
const ENV_ASSIGN = /^[A-Z][A-Z0-9]*_[A-Z0-9_]*\s*=\s*(.+)$/;

const BARE_HOST_URL = /^(?:(?:localhost|\[[^\]]+\]|(?:\d{1,3}\.){3}\d{1,3}|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(?::\d{1,5})?|[a-zA-Z0-9-]+:\d{1,5})(?:\/.*)?$/i;

const ENDPOINT_SUFFIXES: Readonly<Record<string, readonly string[]>> = {
  openai: ['/chat/completions', '/responses'],
  compatible: ['/chat/completions', '/responses'],
  llm: ['/chat/completions', '/responses'],
  chat: ['/chat/completions', '/responses'],
  anthropic: ['/v1/messages', '/messages'],
  tts_openai: ['/v1/audio/speech', '/audio/speech', '/v1'],
  searxng: ['/search'],
};

function stripInvisible(text: string): string {
  return text.replace(INVISIBLE_CHARS, '');
}

function unwrapQuotes(text: string, opts?: { allowTrailingPunct?: boolean; angle?: boolean }): string {
  const pairs = opts?.angle ? [...QUOTES, ANGLE] : QUOTES;
  for (const [left, right] of pairs) {
    if (text.length >= 2 && text.startsWith(left) && text.endsWith(right)) {
      return text.slice(left.length, text.length - right.length);
    }
    if (
      opts?.allowTrailingPunct &&
      text.length >= 3 &&
      text.startsWith(left) &&
      (text.endsWith(`${right},`) || text.endsWith(`${right};`))
    ) {
      return text.slice(left.length, text.length - 2);
    }
  }
  return text;
}

/** Strip invisible chars, matched outer quotes, and common header/env prefixes from a pasted key or token. */
export function cleanSecret(raw: string): string {
  let value = stripInvisible(raw).trim();
  if (!value || value.includes('\n') || value.includes('\r')) return value;
  const rules: ReadonlyArray<readonly [RegExp, boolean]> = [
    [BEARER, false],
    [SHELL_EXPORT, true],
    [KEY_LABEL, false],
    [ENV_ASSIGN, false],
  ];
  for (let i = 0; i < 3; i += 1) {
    const before = value;
    value = unwrapQuotes(value, { allowTrailingPunct: true }).trim();
    for (const [pattern, stripSemi] of rules) {
      const match = pattern.exec(value);
      if (match) {
        let inner = match[1]!.trim();
        if (stripSemi && inner.endsWith(';')) inner = inner.slice(0, -1).trim();
        if (inner) value = inner;
        break;
      }
    }
    if (value === before) break;
  }
  return value;
}

interface CleanUrlOptions {
  schemes?: readonly ['http', 'https'] | readonly ['ws', 'wss'];
  endpointSuffixes?: readonly string[];
}

/** Normalize a pasted API/service URL without weakening validation of malformed or insecure addresses. */
function cleanUrl(raw: string, opts?: CleanUrlOptions): string {
  const schemes = opts?.schemes ?? (['http', 'https'] as const);
  const suffixes = opts?.endpointSuffixes ?? [];
  let value = stripInvisible(raw).trim();
  if (!value || value.includes('\n') || value.includes('\r')) return value;
  value = unwrapQuotes(value, { allowTrailingPunct: true, angle: true }).trim();
  value = value.replaceAll('：', ':').replaceAll('／', '/');
  if (!value.includes('://') && !/\s/.test(value) && BARE_HOST_URL.test(value)) {
    const probe = URL.parse(`http://${value}`);
    if (probe) {
      const scheme = isLocalNetwork(probe) ? schemes[0] : schemes[1];
      value = `${scheme}://${value}`;
    }
  }
  if (/\s/.test(value) || /^(?:https?|wss?):[\\/]*[^\\/?#]*@/i.test(value)) return value;
  const parsed = URL.parse(value);
  if (!parsed || !['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return value;
  if (!parsed.search && !parsed.hash && parsed.pathname) {
    let path = parsed.pathname.replace(/\/+$/, '');
    const lower = path.toLowerCase();
    for (const suffix of [...suffixes].sort((a, b) => b.length - a.length)) {
      if (lower.endsWith(suffix.toLowerCase())) {
        path = path.slice(0, path.length - suffix.length).replace(/\/+$/, '');
        break;
      }
    }
    if (path !== parsed.pathname) {
      value = `${parsed.protocol}//${parsed.host}${path}`;
    }
  }
  return value;
}

export function cleanApiUrl(raw: string, kind: string): string {
  if (kind === 'onebot') return cleanUrl(raw, { schemes: ['ws', 'wss'] });
  return cleanUrl(raw, { endpointSuffixes: ENDPOINT_SUFFIXES[kind] ?? [] });
}

/** Strip invisible chars, whitespace, and matched outer quotes/backticks/trailing punctuation from a model ID. */
export function cleanModelId(raw: string): string {
  const value = stripInvisible(raw).trim();
  if (!value || value.includes('\n') || value.includes('\r')) return value;
  return unwrapQuotes(value, { allowTrailingPunct: true }).trim();
}

/** Extract a host name from a pasted URL, wildcard pattern, or quoted domain. */
export function cleanDomain(raw: string): string {
  let value = stripInvisible(raw).trim();
  if (!value || /\s/.test(value)) return value;
  value = unwrapQuotes(value, { allowTrailingPunct: true, angle: true }).trim();
  value = value.replaceAll('：', ':').replaceAll('／', '/');
  if (value.startsWith('[') && value.endsWith(']')) return value;
  if (value.startsWith('*.')) value = value.slice(2);
  if (value.includes('://') || /[/?#:]/.test(value)) {
    const parsed = URL.parse(value.includes('://') ? value : `http://${value}`);
    if (parsed?.hostname) value = parsed.hostname;
  }
  return value.replace(/\.$/, '');
}

/** Strip invisible chars, outer whitespace, and matched outer quotes from a local directory path. */
export function cleanPath(raw: string): string {
  const value = stripInvisible(raw).trim();
  if (!value || value.includes('\n') || value.includes('\r')) return value;
  return unwrapQuotes(value).trim();
}

/** Apply `clean` to the result of pasting into an input, replacing the text only when cleaning changes it. */
export function pasteCleaned(
  e: ClipboardEvent<HTMLInputElement>,
  current: string,
  clean: (v: string) => string,
  apply: (v: string) => void,
): void {
  const start = e.currentTarget.selectionStart ?? current.length;
  const end = e.currentTarget.selectionEnd ?? current.length;
  const pasted = e.clipboardData.getData('text');
  const raw = current.slice(0, start) + pasted + current.slice(end);
  const cleaned = clean(raw);
  if (cleaned !== raw) {
    e.preventDefault();
    apply(cleaned);
  }
}
