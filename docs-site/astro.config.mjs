import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import { BASE, DOCS, GITHUB, SITE, pageFiles, pageId } from './src/docs.mjs';

const MANUAL_EN = {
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

const group = (label, en, items, options) => ({ label, translations: { en }, items, ...options });
const page = (slug, label, en) => ({ slug, label, translations: { en } });
const folder = (directory) => ({ autogenerate: { directory } });

const manual = JSON.parse(readFileSync(join(DOCS, 'manual/index.json'), 'utf8')).groups;
for (const { id } of manual) {
  if (!MANUAL_EN[id]) throw new Error(`docs/manual/index.json: group ${id} has no English label in MANUAL_EN of docs-site/astro.config.mjs`);
}
const start = ['features', 'components', 'product'];
const listed = (id) => ['index', 'troubleshooting', ...start].includes(id) || /^(en|manual|guides)(\/|$)/.test(id);

export default defineConfig({
  site: SITE,
  base: BASE,
  outDir: '../web/dist-docs',
  trailingSlash: 'always',
  // The app icon, as the favicon.
  publicDir: '../app/packaging/ui-art-src/brand',
  integrations: [
    starlight({
      title: 'Agentic Complex',
      favicon: '/AppIcon-1024.svg',
      social: [{ icon: 'github', label: 'GitHub', href: GITHUB }],
      customCss: ['./src/site.css'],
      // Full weight on page length: a short manual page about the words comes before a long reference page that repeats them.
      pagefind: { ranking: { pageLength: 1 } },
      locales: { root: { label: '简体中文', lang: 'zh-CN' }, en: { label: 'English', lang: 'en' } },
      sidebar: [
        group('开始', 'Start', [page('index', '简介', 'Introduction'), ...start]),
        group('使用手册', 'Manual', [page('manual', '手册目录', 'Contents (Chinese)'), ...manual.map(({ id, label }) => group(label, MANUAL_EN[id], [folder(`manual/${id}`)], { collapsed: true }))]),
        group('部署与微调', 'Deployment & Tuning', [folder('guides')]),
        'troubleshooting',
        group('架构与开发', 'Architecture & Development', pageFiles().map(pageId).filter((id) => !listed(id)), { collapsed: true }),
      ],
    }),
  ],
});
