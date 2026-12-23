// The manual and the guides, read from docs/manual and docs/guides: over half a megabyte of text, so only the help panel's chunk
// imports it, and ⌘K once it is open. The website (docs-site/) reads the same files on its own.
import manualIndex from '../../../../docs/manual/index.json' with { type: 'json' };
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import i18next, { language } from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import type { CodexEntry, CodexEntryText, CodexGroup, CodexGuide } from './types';

import localGuideZh from '../../../../docs/guides/local-models.md?raw';
import localGuideEn from '../../../../docs/guides/local-models.en.md?raw';
import ttsGuideZh from '../../../../docs/guides/tts-deploy.md?raw';
import ttsGuideEn from '../../../../docs/guides/tts-deploy.en.md?raw';
import motionGuideZh from '../../../../docs/guides/motion-import.md?raw';
import motionGuideEn from '../../../../docs/guides/motion-import.en.md?raw';
import extGuideZh from '../../../../docs/guides/browser-extension.md?raw';
import extGuideEn from '../../../../docs/guides/browser-extension.en.md?raw';

const MANUAL_KEYS = new Set(['id', 'group', 'title', 'order', 'plugin', 'target', 'tour', 'related']);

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

function parseManual(file: string, text: string): ManualSource {
  const lines = text.split('\n');
  if (lines[0] !== '---') throw new Error(`${file}: does not start with ---`);
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error(`${file}: no closing ---`);
  const head: Record<string, string> = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([a-z]+): (.+)$/.exec(line);
    if (!m) throw new Error(`${file}: head line is not key: value: ${line}`);
    const key = m[1]!;
    if (!MANUAL_KEYS.has(key)) throw new Error(`${file}: unknown key ${key}`);
    if (key in head) throw new Error(`${file}: key ${key} twice`);
    head[key] = m[2]!.trim();
  }
  // The website's address of the page has the file's name in it, the app's link to it the id.
  if (!file.replace(/\.en\.md$/, '.md').endsWith(`/${head.id}.md`)) throw new Error(`${file}: the file is not named after its id`);
  return { head, body: lines.slice(end + 1).join('\n') };
}

export const CODEX_GROUPS: readonly CodexGroup[] = manualIndex.groups.map((g) => ({
  ...g,
  labelEn: GROUP_EN[g.id] ?? g.label,
}));

const manualFiles = import.meta.glob<string>('../../../../docs/manual/*/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** The title of a manual text, and the part of it the app shows: what stands before its `<!-- web -->` line, and whether the website has more. */
function inApp({ head, body: text }: ManualSource): CodexEntryText {
  const [body = '', ...rest] = text.split(/^<!-- web -->$/m);
  return { title: head.title!, body: body.trim(), ...(rest.length ? { more: true } : {}) };
}

/** A page from its Chinese file and its `.en.md`, whose head is the Chinese one with the title translated. */
function entryOf(zh: ManualSource, en: ManualSource | undefined): CodexEntry {
  const { head } = zh;
  const texts = { zh: inApp(zh), ...(en ? { en: inApp(en) } : {}) };
  const shown = () => (language() !== 'zh-Hans' && texts.en) || texts.zh;
  return {
    id: head.id!,
    group: head.group!,
    get title() { return shown().title; },
    get body() { return shown().body; },
    get more() { return shown().more; },
    ...texts,
    order: Number(head.order),
    ...(head.plugin ? { plugin: head.plugin as PluginId } : {}),
    ...(head.target ? { target: JSON.parse(head.target) as NavTarget } : {}),
    ...(head.tour ? { tour: head.tour } : {}),
    related: (head.related ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

/** A group's name in the interface's language; Japanese reads the English one. */
export const groupLabel = (g: CodexGroup): string => (language() !== 'zh-Hans' && g.labelEn) || g.label;

const groupAt = (id: string) => CODEX_GROUPS.findIndex((g) => g.id === id);

const manualSource = (path: string): ManualSource => parseManual(path.slice(path.indexOf('docs/manual/') + 'docs/manual/'.length), manualFiles[path]!);

export const BUILTIN_ENTRIES: readonly CodexEntry[] = Object.keys(manualFiles)
  .filter((path) => !path.endsWith('.en.md'))
  .map((path) => {
    const en = path.replace(/\.md$/, '.en.md');
    return entryOf(manualSource(path), en in manualFiles ? manualSource(en) : undefined);
  })
  .sort((a, b) => groupAt(a.group) - groupAt(b.group) || a.order - b.order);

/** A guide's title and subtitle are read in the display language each time. */
export const BUILTIN_GUIDES: readonly CodexGuide[] = [
  {
    id: 'local-models',
    get title() { return i18next.t('features:guides.localModels.title'); },
    get subtitle() { return i18next.t('features:guides.localModels.subtitle'); },
    bodyZh: localGuideZh.trim(),
    bodyEn: localGuideEn.trim(),
  },
  {
    id: 'tts-deploy',
    get title() { return i18next.t('features:guides.ttsDeploy.title'); },
    get subtitle() { return i18next.t('features:guides.ttsDeploy.subtitle'); },
    bodyZh: ttsGuideZh.trim(),
    bodyEn: ttsGuideEn.trim(),
  },
  {
    id: 'motion-import',
    get title() { return i18next.t('features:guides.motionImport.title'); },
    get subtitle() { return i18next.t('features:guides.motionImport.subtitle'); },
    bodyZh: motionGuideZh.trim(),
    bodyEn: motionGuideEn.trim(),
  },
  {
    id: 'browser-extension',
    get title() { return i18next.t('features:guides.browserExtension.title'); },
    get subtitle() { return i18next.t('features:guides.browserExtension.subtitle'); },
    bodyZh: extGuideZh.trim(),
    bodyEn: extGuideEn.trim(),
  },
];

const BY_ID = new Map(BUILTIN_ENTRIES.map((e) => [e.id, e]));

export const codexEntry = (id: string): CodexEntry | undefined => BY_ID.get(id);

/** Entries and guides that match, best first (the manual's search field and ⌘K). */
export function searchCodex(query: string): { entries: CodexEntry[]; guides: CodexGuide[] } {
  const q = query.trim().toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  const scoreText = (title: string, body: string): number => {
    const t = title.toLowerCase();
    const b = body.toLowerCase();
    let score = 0;
    if (t === q) score += 100;
    else if (t.includes(q)) score += 50;
    if (b.includes(q)) score += 20;
    for (const tok of tokens) {
      if (t.includes(tok)) score += 15;
      if (b.includes(tok)) score += 5;
    }
    return score;
  };
  const entries = BUILTIN_ENTRIES
    .map((e) => ({ e, s: scoreText(e.title, `${e.id} ${e.plugin ?? ''} ${e.body}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.e);
  const guides = BUILTIN_GUIDES
    .map((g) => ({ g, s: scoreText(g.title, `${g.subtitle} ${g.bodyZh} ${g.bodyEn}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.g);
  return { entries, guides };
}
