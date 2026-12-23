// Writes manifest.json, codex-bundle.json (the app's notices), llms.txt and llms-full.txt into the built site.
// Usage: node scripts/emit-bundle.mjs [output directory]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCS, readDoc, readNotices, siteMarkdown } from '../src/docs.mjs';

const OUT = resolve(process.argv[2] ?? fileURLToPath(new URL('../../web/dist-docs', import.meta.url)));

function manualEntry(rel) {
  const { head, body } = readDoc(rel);
  for (const key of ['id', 'group', 'title', 'order']) if (!head[key]) throw new Error(`docs/${rel}: needs ${key}`);
  return {
    english: rel.endsWith('.en.md'),
    id: head.id,
    group: head.group,
    title: head.title,
    order: Number(head.order),
    body: siteMarkdown(rel, body).markdown,
  };
}

const { groups } = JSON.parse(readFileSync(join(DOCS, 'manual/index.json'), 'utf8'));
const manual = groups.flatMap((g) =>
  readdirSync(join(DOCS, 'manual', g.id))
    .filter((file) => file.endsWith('.md'))
    .map((file) => manualEntry(`manual/${g.id}/${file}`))
    .filter((entry) => !entry.english)
    .sort((a, b) => a.order - b.order),
);

const guides = readdirSync(join(DOCS, 'guides'))
  .filter((file) => file.endsWith('.md') && !file.endsWith('.en.md'))
  .sort()
  .map((file) => {
    const rel = `guides/${file}`;
    const { body } = readDoc(rel);
    const title = /^# (.+)$/m.exec(body)?.[1];
    if (!title) throw new Error(`docs/${rel}: has no "# " title`);
    return { id: file.replace(/\.md$/, ''), title, body: siteMarkdown(rel, body).markdown };
  });
const notices = readNotices();

const hash = createHash('sha256').update(JSON.stringify(notices)).digest('hex').slice(0, 10);
const updatedAt = new Date().toISOString();
const version = `${updatedAt.slice(0, 10).replace(/-/g, '')}.${hash.slice(0, 6)}`;

const bundleJson = JSON.stringify({ version, updated_at: updatedAt, notices });
const manifest = {
  version,
  updated_at: updatedAt,
  bundle_url: './codex-bundle.json',
  bundle_bytes: Buffer.byteLength(bundleJson, 'utf8'),
  notices: notices.map(({ id, tag, date, title, summary }) => ({ id, tag, date, title, summary })),
};

const llmsLines = [
  '# Agentic Complex Documentation',
  '',
  '> Desktop character companion for macOS and Windows with modular AI, voice, screen reading, live desktop collaboration, dance, and external agent integrations.',
  '',
  '## Feature Manual',
  ...groups.flatMap((g) => {
    const items = manual.filter((e) => e.group === g.id);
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
  ...manual.map((e) => `## ${e.title} (${e.id})\n\n${e.body}`),
  ...guides.map((g) => `## Guide: ${g.title} (${g.id})\n\n${g.body}`),
];

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'codex-bundle.json'), bundleJson, 'utf8');
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
writeFileSync(join(OUT, 'llms.txt'), llmsLines.join('\n') + '\n', 'utf8');
writeFileSync(join(OUT, 'llms-full.txt'), fullParts.join('\n\n---\n\n') + '\n', 'utf8');
writeFileSync(join(OUT, '.nojekyll'), '', 'utf8');

console.log(`DOCS-BUNDLE ok version=${version} notices=${notices.length} bundle=${(Buffer.byteLength(bundleJson, 'utf8') / 1024).toFixed(1)}KB`);
