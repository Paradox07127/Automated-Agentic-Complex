// The manual and the guides, read from docs/manual and docs/guides: over half a megabyte of text, so only the help panel's chunk
// imports it, and ⌘K once it is open. The website (docs-site/) reads the same files on its own.
import manualIndex from '../../../../docs/manual/index.json' with { type: 'json' };
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import i18next, { language } from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import type { CodexEntry, CodexEntryText, CodexGroup } from './types';

const GROUP_EN: Record<string, string> = {
  start: 'First Steps',
  her: 'Meet Her',
  basics: 'Basics',
  talk: 'Chat & Voice',
  character: 'Character & Looks',
  sense: 'Screen & Briefs',
  tasks: 'Tasks & Agents',
  look: 'Visuals & Behavior',
  privacy: 'Privacy & Data',
  trouble: 'Troubleshooting',
};

interface ManualSource {
  head: Record<string, string>;
  body: string;
}

function parseManual(text: string): ManualSource {
  const [, head, body] = /^---\n([^]*?)\n---\n([^]*)$/.exec(text)!;
  return { head: Object.fromEntries(head!.split('\n').map((line) => line.split(/: (.*)/, 2))) as Record<string, string>, body: body! };
}

export const CODEX_GROUPS: readonly CodexGroup[] = manualIndex.groups.map((g) => ({
  ...g,
  labelEn: GROUP_EN[g.id] ?? g.label,
}));

const manualFiles = import.meta.glob<string>('../../../../docs/manual/*/*.md', { query: '?raw', import: 'default', eager: true });

/** The title of a manual text, and the part of it the app shows: what stands before its `<!-- web -->` line, and whether the website has more. */
function inApp({ head, body: text }: ManualSource): CodexEntryText {
  const [body = '', ...rest] = text.split(/^<!-- web -->$/m);
  return { title: head.title!, body: body.trim(), ...(rest.length ? { more: true } : {}) };
}

/** A page from its Chinese file and its `.en.md`, whose head is the Chinese one with the title translated. */
function entryOf(zh: ManualSource, en: ManualSource | undefined): CodexEntry {
  const { head } = zh;
  const zhText = inApp(zh);
  const enText = en && inApp(en);
  const shown = () => (language() !== 'zh-Hans' && enText) || zhText;
  return {
    id: head.id!,
    group: head.group!,
    get title() { return shown().title; },
    get body() { return shown().body; },
    get more() { return shown().more; },
    english: en != null,
    order: Number(head.order),
    ...(head.plugin ? { plugin: head.plugin as PluginId } : {}),
    ...(head.target ? { target: JSON.parse(head.target) as NavTarget } : {}),
    ...(head.tour ? { tour: head.tour } : {}),
  };
}

/** A group's name in the interface's language; Japanese reads the English one. */
export const groupLabel = (g: CodexGroup): string => (language() !== 'zh-Hans' && g.labelEn) || g.label;

const groupAt = (id: string) => CODEX_GROUPS.findIndex((g) => g.id === id);

export const BUILTIN_ENTRIES: readonly CodexEntry[] = Object.keys(manualFiles)
  .filter((path) => !path.endsWith('.en.md'))
  .map((path) => {
    const en = path.replace(/\.md$/, '.en.md');
    return entryOf(parseManual(manualFiles[path]!), en in manualFiles ? parseManual(manualFiles[en]!) : undefined);
  })
  .sort((a, b) => groupAt(a.group) - groupAt(b.group) || a.order - b.order);

const guideFiles = import.meta.glob<string>('../../../../docs/guides/*.md', { query: '?raw', import: 'default', eager: true });

/** The guides, which open on the website: their titles in the display language, and their Chinese and English text for the search. */
const GUIDES = (['localModels', 'ttsDeploy', 'motionImport', 'browserExtension'] as const).map((key) => {
  const id = key.replace(/[A-Z]/, (c) => `-${c.toLowerCase()}`);
  const file = `../../../../docs/guides/${id}`;
  return {
    id,
    get title() { return i18next.t(`features:guides.${key}.title`); },
    get subtitle() { return i18next.t(`features:guides.${key}.subtitle`); },
    body: `${guideFiles[`${file}.md`]!} ${guideFiles[`${file}.en.md`]!}`,
  };
});

const BY_ID = new Map(BUILTIN_ENTRIES.map((e) => [e.id, e]));

export const codexEntry = (id: string): CodexEntry | undefined => BY_ID.get(id);

/** Of `items` those that match, best first. */
function ranked<T extends { title: string }>(items: readonly T[], query: string, bodyOf: (item: T) => string): T[] {
  const q = query.trim().toLowerCase();
  const tokens = q.split(/\s+/);
  const score = (item: T): number => {
    const t = item.title.toLowerCase();
    const b = bodyOf(item).toLowerCase();
    let s = (t === q ? 100 : t.includes(q) ? 50 : 0) + (b.includes(q) ? 20 : 0);
    for (const tok of tokens) s += (t.includes(tok) ? 15 : 0) + (b.includes(tok) ? 5 : 0);
    return s;
  };
  return items
    .map((item) => ({ item, s: score(item) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.item);
}

/** `query` is not blank. */
export const searchEntries = (query: string) => ranked(BUILTIN_ENTRIES, query, (e) => `${e.id} ${e.plugin ?? ''} ${e.body}`);
export const searchGuides = (query: string) => ranked(GUIDES, query, (g) => `${g.subtitle} ${g.body}`);
