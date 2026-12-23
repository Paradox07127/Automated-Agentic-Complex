// 复制诊断信息: version, build, platform, process states, error codes with their counts, the names of the crash dumps; no free text (no log line, detail,
// reason, window title or path), so it can be shared as it is. Reading the logs is the caller's.
import { i18n } from './i18n.ts';
import { isObject, parseJson } from './json.ts';
import type { ChildState } from './agentd.ts';

const lines = (text: string) => text.split(/\r\n|\r|\n/).filter((l) => l !== '');

/** A process state without its free-text reason: `failed(<code>)`, `backoff(<seconds>[ <code>])`, else its kind. */
export function stateCode(s: ChildState): string {
  switch (s.kind) {
    case 'failed': return `failed(${s.code ?? '?'})`;
    case 'backoff': return `backoff(${s.seconds}${s.code === undefined ? '' : ` ${s.code}`})`;
    default: return s.kind;
  }
}

/** Each (component, code) of error.jsonl's records as `component code ×<count> · <last t>`, the latest first; a line that is
 *  not a record is skipped. */
export function errorCodeCounts(text: string): string[] {
  const seen = new Map<string, { count: number; last: string }>();
  for (const l of lines(text)) {
    const r = parseJson(l);
    if (!isObject(r) || typeof r.code !== 'string') continue;
    const key = `${String(r.component)} ${r.code}`, t = typeof r.t === 'string' ? r.t : '?';
    const prior = seen.get(key) ?? { count: 0, last: '' };
    seen.set(key, { count: prior.count + (typeof r.count === 'number' && r.count > 1 ? r.count : 1), last: t > prior.last ? t : prior.last });
  }
  return [...seen].sort(([, a], [, b]) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0)).map(([k, v]) => `${k} ×${v.count} · ${v.last}`);
}

/** `children` are (name, stateCode) in the order shown, `codes` errorCodeCounts'. */
export function diagnosticsText(version: string, build: string, os: string, children: [string, string][], codes: string[],
  dumps: string[]): string {
  // The fields are joined as errorCodeCounts joins them.
  const fields = `${i18n.t('appCommon:diagnostics.count')} · ${i18n.t('appCommon:diagnostics.latest')}`;
  return [`Agentic Complex ${version} (${build})`, i18n.t('appCommon:diagnostics.platform', { os }), '', i18n.t('appCommon:diagnostics.children'),
    ...children.map(([n, s]) => `${n}: ${s}`), '', i18n.t('appCommon:diagnostics.codes', { fields }), ...codes,
    ...(dumps.length > 0 ? ['', i18n.t('appCommon:diagnostics.dumps'), ...dumps] : [])].join('\n');
}
