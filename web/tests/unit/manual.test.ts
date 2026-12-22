import { afterEach, expect, it } from 'vitest';
import ids from '../../../protocol/ids.json' with { type: 'json' };
import { createFakeBridge } from '../../src/bridge/fake';
import { BUILTIN_ENTRIES, codexEntry, searchCodex } from '../../src/features/codex/data';
import { appTarget, leads, webUrlOf } from '../../src/features/codex/links';
import { TOURS } from '../../src/guide/tours';
import i18n from '../../src/i18n';
import { groupOf } from '../../src/pages/settings/registry';
import { pageRoutes } from '../../src/shell/registry';

/** An installed launch on Windows keeps the desktop shortcut; a macOS one does not. */
const shellOn = (platform: 'mac' | 'windows') => {
  window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true, capabilities: { desktopShortcut: platform === 'windows' } }), platform };
};
afterEach(async () => {
  delete window.agenticComplex;
  await i18n.changeLanguage('zh-Hans');
});

it('the bundled help entries lead to existing pages, settings, tours and related articles', () => {
  const pages = new Set(pageRoutes.map((page) => page.id));
  const tours = new Set(TOURS.filter((t) => t.kind === 'strong').map((t) => t.id));
  expect(BUILTIN_ENTRIES.length).toBeGreaterThan(0);
  for (const entry of BUILTIN_ENTRIES) {
    const { id, target, tour, related } = entry;
    expect(codexEntry(id), id).toBe(entry);
    for (const article of related) expect(codexEntry(article), id).toBeDefined();
    if (tour) expect(tours.has(tour), id).toBe(true);
    if (!target) continue;
    expect(pages.has(target.page), id).toBe(true);
    if (target.page === 'settings' && target.item) {
      const group = groupOf(target.item);
      expect(group, id).not.toBeNull();
      if (target.group) expect(group, id).toBe(target.group);
    }
  }
});

it('every app: link in the docs leads to an existing page and row', () => {
  const docs = import.meta.glob<string>('../../../docs/**/*.md', { query: '?raw', import: 'default', eager: true });
  const links = Object.entries(docs).flatMap(([file, text]) => [...text.matchAll(/\]\((app:[^)\s]+)\)/g)].map((m) => ({ file, href: m[1]! })));
  expect(links.length).toBeGreaterThan(0);
  const dead = () => [...new Set(links.map(({ href }) => href).filter((href) => !leads(appTarget(href))))];
  shellOn('windows');
  expect(dead()).toEqual([]);
  shellOn('mac');
  expect(dead()).toEqual(['app:settings/general/desktopShortcut']);
});

it('a guide ⌘K finds carries its title and subtitle in the display language', async () => {
  await i18n.changeLanguage('en');
  expect(searchCodex('GPT-SoVITS').guides.map((g) => [g.title, g.subtitle])).toEqual([
    ['Voice Service Deployment & Voicepacks', 'Self-hosted GPT-SoVITS lip-sync service, voicepacks, and SSH/LAN connection'],
  ]);
  await i18n.changeLanguage('ja');
  expect(searchCodex('GPT-SoVITS').guides.map((g) => g.title)).toEqual(['音声サービスのデプロイとボイスパック']);
});

it('a manual page reads its .en.md in English and Japanese, and its Chinese text where it has none', async () => {
  const first = codexEntry('first-steps')!;
  const han = /\p{Script=Han}/u;
  expect(first.title).toBe('第一次使用');
  await i18n.changeLanguage('en');
  expect(first.title).not.toMatch(han);
  expect(first.body).not.toMatch(han);
  expect(searchCodex('wizard').entries.map((e) => e.id)).toContain('first-steps');
  for (const e of BUILTIN_ENTRIES) expect([e.title, e.body], e.id).toEqual(e.en ? [e.en.title, e.en.body] : [e.zh.title, e.zh.body]);
  await i18n.changeLanguage('ja');
  expect(first.title).toBe(first.en!.title);
});

it('the Windows word for the app’s icon, 托盘 or tray, finds the article on it', async () => {
  expect(searchCodex('托盘').entries[0]?.id).toBe('menu-icon');
  await i18n.changeLanguage('en');
  expect(searchCodex('tray').entries[0]?.id).toBe('menu-icon');
});

it('a website link with a heading opens the page in its file’s language, any other in the app’s', async () => {
  const site = ids.urls.docs_site;
  expect(webUrlOf('../../troubleshooting.en.md#voice')).toBe(`${site}/en/troubleshooting/#voice`);
  await i18n.changeLanguage('en');
  expect(webUrlOf('../../troubleshooting.md#声音')).toBe(`${site}/troubleshooting/#声音`);
  expect(webUrlOf('../../troubleshooting.md')).toBe(`${site}/en/troubleshooting/`);
});
