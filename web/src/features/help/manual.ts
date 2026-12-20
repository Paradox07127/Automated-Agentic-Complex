// The user manual of docs/manual, bundled into the app: each entry's head and body, in index.json's group order then `order`.
import index from '../../../../docs/manual/index.json' with { type: 'json' };
import type { NavTarget } from '../../shell/nav';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

const KEYS = new Set(['id', 'group', 'title', 'order', 'plugin', 'target', 'tour', 'related']);

interface ManualSource {
  file: string;
  head: Record<string, string>;
  body: string;
}

/** The `key: value` lines between the opening `---` pair; throws on anything else. */
function parse(file: string, text: string): ManualSource {
  const lines = text.split('\n');
  if (lines[0] !== '---') throw new Error(`${file}: does not start with ---`);
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error(`${file}: no closing ---`);
  const head: Record<string, string> = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([a-z]+): (.+)$/.exec(line);
    if (!m) throw new Error(`${file}: head line is not key: value: ${line}`);
    const key = m[1]!;
    if (!KEYS.has(key)) throw new Error(`${file}: unknown key ${key}`);
    if (key in head) throw new Error(`${file}: key ${key} twice`);
    head[key] = m[2]!.trim();
  }
  return { file, head, body: lines.slice(end + 1).join('\n') };
}

export interface ManualGroup {
  id: string;
  label: string;
}

export interface ManualEntry {
  id: string;
  group: string;
  title: string;
  order: number;
  plugin?: PluginId;
  target?: NavTarget;
  /** A strong tour's id: 教我用 runs it. */
  tour?: string;
  related: string[];
  /** Markdown: paragraphs, **bold**, `- ` and `1. ` lists, `[text](file.md)` links and `{key:hk_x}` tokens. */
  body: string;
}

export const MANUAL_GROUPS: readonly ManualGroup[] = index.groups;

const files = import.meta.glob<string>('../../../../docs/manual/*/*.md', { query: '?raw', import: 'default', eager: true });

function entryOf({ head, body }: ManualSource): ManualEntry {
  return {
    id: head.id!,
    group: head.group!,
    title: head.title!,
    order: Number(head.order),
    ...(head.plugin ? { plugin: head.plugin as PluginId } : {}),
    ...(head.target ? { target: JSON.parse(head.target) as NavTarget } : {}),
    ...(head.tour ? { tour: head.tour } : {}),
    related: (head.related ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    body: body.trim(),
  };
}

const groupAt = (id: string) => MANUAL_GROUPS.findIndex((g) => g.id === id);

export const MANUAL: readonly ManualEntry[] = Object.entries(files)
  .map(([path, text]) => entryOf(parse(path.slice(path.indexOf('docs/manual/') + 'docs/manual/'.length), text)))
  .sort((a, b) => groupAt(a.group) - groupAt(b.group) || a.order - b.order);

const BY_ID = new Map(MANUAL.map((e) => [e.id, e]));

export const manualEntry = (id: string): ManualEntry | undefined => BY_ID.get(id);

export const groupEntries = (group: string): ManualEntry[] => MANUAL.filter((e) => e.group === group);

/** The entries whose `target` lands on `page`. */
export const pageEntries = (page: string | undefined): ManualEntry[] => MANUAL.filter((e) => e.target?.page === page);
