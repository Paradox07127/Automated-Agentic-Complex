// Writes manifest.json, codex-bundle.json (the app's online sync), llms.txt and llms-full.txt into the built site.
// Usage: node scripts/emit-bundle.mjs [output directory]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCS, readDoc, readNotices } from '../src/docs.mjs';

const OUT = resolve(process.argv[2] ?? fileURLToPath(new URL('../../web/dist-docs', import.meta.url)));
const WEB_ONLY = /^<!-- web -->$/m;

function manualEntry(rel) {
  const { head, body } = readDoc(rel);
  return {
    id: head.id,
    group: head.group,
    title: head.title,
    order: Number(head.order ?? 0),
    ...(head.plugin ? { plugin: head.plugin } : {}),
    ...(head.target ? { target: JSON.parse(head.target) } : {}),
    ...(head.tour ? { tour: head.tour } : {}),
    related: (head.related ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    body,
  };
}

const { groups } = JSON.parse(readFileSync(join(DOCS, 'manual/index.json'), 'utf8'));
const manual = groups.flatMap((g) =>
  readdirSync(join(DOCS, 'manual', g.id))
    .filter((file) => file.endsWith('.md'))
    .map((file) => manualEntry(`manual/${g.id}/${file}`))
    .sort((a, b) => a.order - b.order),
);
// The app shows a page only up to its web-only part.
const entries = manual.map((e) => ({ ...e, body: e.body.split(WEB_ONLY)[0].trim() }));

const guide = (id, title) => ({ id, title, bodyZh: readDoc(`guides/${id}.md`).body, bodyEn: readDoc(`guides/${id}.en.md`).body });
const guides = [
  guide('local-models', '本地模型与外部内核快速接入'),
  guide('tts-deploy', '语音服务部署与声线微调指南'),
  guide('motion-import', '外部动作、舞蹈工程与 MMD 导入'),
  guide('browser-extension', '浏览器扩展安装与隐私过滤'),
];
const notices = readNotices();

const payloadCore = { notices, entries, guides };
const hash = createHash('sha256').update(JSON.stringify(payloadCore)).digest('hex').slice(0, 10);
const updatedAt = new Date().toISOString();
const version = `${updatedAt.slice(0, 10).replace(/-/g, '')}.${hash.slice(0, 6)}`;

const bundleJson = JSON.stringify({ version, updated_at: updatedAt, ...payloadCore });
const manifest = {
  version,
  updated_at: updatedAt,
  bundle_url: './codex-bundle.json',
  bundle_bytes: Buffer.byteLength(bundleJson, 'utf8'),
  entry_count: entries.length,
  guide_count: guides.length,
  notices: notices.map(({ id, tag, date, title, summary }) => ({ id, tag, date, title, summary })),
};

const llmsLines = [
  '# Agentic Complex Documentation',
  '',
  '> Desktop character companion for macOS and Windows with modular AI, voice, screen reading, live desktop collaboration, dance, and external agent integrations.',
  '',
  '## Feature Manual',
  ...groups.flatMap((g) => {
    const items = entries.filter((e) => e.group === g.id);
    if (!items.length) return [];
    return [`### ${g.label}`, ...items.map((e) => `- ${e.title} (id: ${e.id})`)];
  }),
  '',
  '## Deployment & Tuning Guides',
  ...guides.map((g) => `- ${g.title} (id: ${g.id})`),
  '',
  'Full text: ./llms-full.txt',
];
const fullParts = [
  '# Agentic Complex — Complete User & Deployment Documentation',
  `Version: ${version}`,
  '',
  ...manual.map((e) => `## ${e.title} (${e.id})\n\n${e.body.replace(WEB_ONLY, '')}`),
  ...guides.map((g) => `## Guide: ${g.title} (${g.id})\n\n${g.bodyZh}`),
];

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'codex-bundle.json'), bundleJson, 'utf8');
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
writeFileSync(join(OUT, 'llms.txt'), llmsLines.join('\n') + '\n', 'utf8');
writeFileSync(join(OUT, 'llms-full.txt'), fullParts.join('\n\n---\n\n') + '\n', 'utf8');
writeFileSync(join(OUT, '.nojekyll'), '', 'utf8');

console.log(`DOCS-BUNDLE ok version=${version} entries=${entries.length} notices=${notices.length} bundle=${(Buffer.byteLength(bundleJson, 'utf8') / 1024).toFixed(1)}KB`);
