// Unified Codex data layer: single source of truth reading directly from docs/manual, docs/guides, docs/notices, docs/troubleshooting.md,
// and protocol/plugins/plugins.generated.mts. The website (docs-site/) reads the same files on its own.
import manualIndex from '../../../../docs/manual/index.json' with { type: 'json' };
import { PLUGINS, type PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import { voiceInterface } from '../../domain/voiceState';
import i18next, { language } from '../../i18n';
import type { NavTarget } from '../../shell/nav';
import type {
  CodexEntry,
  CodexEntryText,
  CodexGroup,
  CodexGuide,
  CodexNotice,
  CodexOpenDetail,
  CodexShowcaseItem,
  SetupTier,
} from './types';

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

const NOTICE_TAGS: readonly CodexNotice['tag'][] = ['RELEASE', 'GUIDE', 'SYSTEM'];

/** One announcement: a head of `key: value` lines, the Chinese text, `<!-- en -->`, the English text; a text's first paragraph is its summary. */
function parseNotice(file: string, text: string): CodexNotice {
  const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*?)\n<!-- en -->\n([\s\S]*)$/.exec(text);
  if (!parts) throw new Error(`${file}: needs a head, a Chinese text, <!-- en --> and an English text`);
  const head = Object.fromEntries(
    parts[1]!.split('\n').map((line) => {
      const at = line.indexOf(': ');
      return [line.slice(0, at), line.slice(at + 2).trim()];
    }),
  );
  const { id, date, title, titleEn, banner, bannerEn, min_version, max_version } = head;
  const tag = NOTICE_TAGS.find((t) => t === head.tag);
  if (!id || !tag || !date || !title || !titleEn) throw new Error(`${file}: needs id, tag, date, title and titleEn`);
  const read = (body: string) => {
    const [summary = '', ...rest] = body.trim().split('\n\n');
    return { summary, body: rest.join('\n\n') || summary };
  };
  const zh = read(parts[2]!);
  const en = read(parts[3]!);
  return {
    id,
    tag,
    date,
    title,
    titleEn,
    summary: zh.summary,
    summaryEn: en.summary,
    body: zh.body,
    bodyEn: en.body,
    ...(banner ? { banner } : {}),
    ...(bannerEn ? { bannerEn } : {}),
    ...(min_version ? { min_version } : {}),
    ...(max_version ? { max_version } : {}),
  };
}

const noticeFiles = import.meta.glob<string>('../../../../docs/notices/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** Newest first. */
export const BUILTIN_NOTICES: readonly CodexNotice[] = Object.entries(noticeFiles)
  .map(([path, text]) => parseNotice(path, text))
  .sort((a, b) => b.date.localeCompare(a.date));

type ShowcaseMeta = Pick<CodexShowcaseItem, 'goal' | 'docId' | 'guideId' | 'guideEntryId' | 'tour'>;

const SHOWCASE_META: Record<PluginId, ShowcaseMeta> = {
  light_ai: {
    goal: 'companion',
    docId: 'ai-chat',
    guideId: 'local-models',
    tour: 'teach-model',
  },
  voice: {
    goal: 'companion',
    docId: 'voice',
    guideId: 'tts-deploy',
    tour: 'teach-voice',
  },
  dance: {
    goal: 'creative',
    docId: 'mmd',
    guideId: 'motion-import',
    tour: 'teach-dance',
  },
  card_game: {
    goal: 'creative',
    docId: 'card-game',
    tour: 'teach-cardgame',
  },
  screen_reading: {
    goal: 'screen',
    docId: 'screen-reading',
    tour: 'teach-reading',
  },
  screen_live: {
    goal: 'screen',
    docId: 'screen-live',
    tour: 'teach-live',
  },
  screen_awareness: {
    goal: 'screen',
    docId: 'screen-awareness',
    guideId: 'browser-extension',
  },
  daily_brief: {
    goal: 'screen',
    docId: 'daily-brief',
  },
  personal_agent: {
    goal: 'screen',
    docId: 'dispatch-tasks',
  },
  computer_use: {
    goal: 'screen',
    docId: 'computer-use',
  },
  harness_bridge: {
    goal: 'coding',
    docId: 'other-kernels',
    guideId: 'local-models',
    tour: 'teach-kernel',
  },
  coding_sessions: {
    goal: 'coding',
    docId: 'coding-sessions',
  },
  external_access: {
    goal: 'coding',
    docId: 'external-agents',
  },
  motion_generation: {
    goal: 'creative',
    docId: 'motion-generation',
    guideEntryId: 'motion-generation',
  },
  motion_capture: {
    goal: 'creative',
    docId: 'motion-capture',
  },
};

export function setupTierOf(pluginId: PluginId): SetupTier {
  const p = PLUGINS.find((x) => x.id === pluginId);
  if (!p) return 'ready';
  if (p.cost === 'service') return 'self_host';
  if (p.cost === 'local' || p.cost === 'none' || p.cost === 'model_partial' || p.cost === 'local_or_service') return 'ready';
  return 'account';
}

export const SHOWCASE_ITEMS: readonly CodexShowcaseItem[] = PLUGINS.map((p) => ({ id: p.id, tier: setupTierOf(p.id), ...SHOWCASE_META[p.id] }));

/** What a feature's 部署指南 opens; null for none. The voice guide is GPT-SoVITS's, so Breeze opens its own manual page. */
export function guideOf(item: CodexShowcaseItem, voiceProvider: unknown): CodexOpenDetail | null {
  if (item.id === 'voice' && voiceInterface(voiceProvider) === 'breeze') return { entryId: 'breeze-voice' };
  if (item.guideEntryId) return { entryId: item.guideEntryId };
  return item.guideId ? { guideId: item.guideId } : null;
}

export interface Codex {
  entries: readonly CodexEntry[];
  guides: readonly CodexGuide[];
  notices: readonly CodexNotice[];
}

/** The built-in texts, which are those of this build, and the built-in notices with the website's. */
export function codexWith(online: readonly CodexNotice[] = []): Codex {
  const notices = new Map([...online, ...BUILTIN_NOTICES].map((n) => [n.id, n]));
  return { entries: BUILTIN_ENTRIES, guides: BUILTIN_GUIDES, notices: [...notices.values()].sort((a, b) => b.date.localeCompare(a.date)) };
}

const BY_ID = new Map(BUILTIN_ENTRIES.map((e) => [e.id, e]));

export const codexEntry = (id: string): CodexEntry | undefined => BY_ID.get(id);

/** Entries and guides that match, best first (the manual's search field and ⌘K). */
export function searchCodex(
  query: string,
  codex: Codex = codexWith(),
): { entries: CodexEntry[]; guides: CodexGuide[] } {
  const q = query.trim().toLowerCase();
  if (!q) return { entries: [...codex.entries], guides: [...codex.guides] };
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
  const entries = codex.entries
    .map((e) => ({ e, s: scoreText(e.title, `${e.id} ${e.plugin ?? ''} ${e.body}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.e);
  const guides = codex.guides
    .map((g) => ({ g, s: scoreText(g.title, `${g.subtitle} ${g.bodyZh} ${g.bodyEn}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.g);
  return { entries, guides };
}
