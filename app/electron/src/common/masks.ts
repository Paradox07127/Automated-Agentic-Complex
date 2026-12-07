// agentd's and the shell's redaction markers (egress.py `_redact_text`, attention.ts `REDACTIONS`) are Chinese in the data;
// `appCommon:mask` holds each marker as its zh-Hans value, and what goes to a page carries it in the display language.
import { i18n, tKey } from './i18n.ts';
import type { StreamEvent } from './page.ts';

let table: { find: RegExp; key: Map<string, string> } | null = null;

function marks() {
  if (table) return table;
  const zh = i18n.getResourceBundle('zh-Hans', 'appCommon').mask as Record<string, string>;
  const key = new Map(Object.entries(zh).map(([k, v]) => [v, k]));
  return (table = { find: new RegExp([...key.keys()].map((w) => w.replace(/[[\]]/g, '\\$&')).join('|'), 'g'), key });
}

/** `text` with each redaction marker in the display language; zh-Hans keeps the data as it is. */
export function unmasked(text: string): string {
  if (i18n.language === 'zh-Hans' || !text.includes('[')) return text;
  const { find, key } = marks();
  return text.replace(find, (m) => tKey(`appCommon:mask.${key.get(m)}`));
}

/** `value` (parsed JSON) with every string in it unmasked. */
export function unmaskedDeep(value: unknown): unknown {
  if (i18n.language === 'zh-Hans') return value;
  const walk = (v: unknown): unknown =>
    typeof v === 'string' ? unmasked(v) : Array.isArray(v) ? v.map(walk) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(value);
}

/** A stream event whose JSON `data` is unmasked; data that is not JSON is unmasked as text. */
export function unmaskedEvent(e: StreamEvent): StreamEvent {
  if (i18n.language === 'zh-Hans') return e;
  let data: string;
  try {
    data = JSON.stringify(unmaskedDeep(JSON.parse(e.data)));
  } catch {
    data = unmasked(e.data);
  }
  return data === e.data ? e : { ...e, data };
}
