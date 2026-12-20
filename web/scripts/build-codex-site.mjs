// Builds the standalone Endfield-style GitHub Pages docs site into web/dist-docs/
// and emits manifest.json, codex-bundle.json (for App online sync), llms.txt, and llms-full.txt.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_DIR = fileURLToPath(new URL('..', import.meta.url));
const ROOT = resolve(WEB_DIR, '..');
const OUT = join(WEB_DIR, 'dist-docs');
const DOCS_DIR = join(ROOT, 'docs');
const MANUAL_DIR = join(DOCS_DIR, 'manual');
const GUIDES_DIR = join(DOCS_DIR, 'guides');

function parseManualFile(file, text) {
  const lines = text.split('\n');
  if (lines[0] !== '---') throw new Error(`${file}: missing frontmatter`);
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error(`${file}: unclosed frontmatter`);
  const head = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([a-z]+): (.+)$/.exec(line);
    if (m) head[m[1]] = m[2].trim();
  }
  return {
    id: head.id,
    group: head.group,
    title: head.title,
    order: Number(head.order ?? 0),
    ...(head.plugin ? { plugin: head.plugin } : {}),
    ...(head.target ? { target: JSON.parse(head.target) } : {}),
    ...(head.tour ? { tour: head.tour } : {}),
    related: (head.related ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    body: lines.slice(end + 1).join('\n').trim(),
  };
}

function collectDocs() {
  const index = JSON.parse(readFileSync(join(MANUAL_DIR, 'index.json'), 'utf8'));
  const groupOrder = new Map(index.groups.map((g, i) => [g.id, i]));
  const entries = [];
  for (const g of index.groups) {
    const dir = join(MANUAL_DIR, g.id);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
      entries.push(parseManualFile(`${g.id}/${file}`, readFileSync(join(dir, file), 'utf8')));
    }
  }
  entries.sort((a, b) => (groupOrder.get(a.group) ?? 99) - (groupOrder.get(b.group) ?? 99) || a.order - b.order);

  const readGuide = (name) => (existsSync(join(GUIDES_DIR, name)) ? readFileSync(join(GUIDES_DIR, name), 'utf8').trim() : '');
  const guides = [
    { id: 'local-models', title: '本地模型与外部内核快速接入', bodyZh: readGuide('local-models.md'), bodyEn: readGuide('local-models.en.md') },
    { id: 'tts-deploy', title: '语音服务部署与声线微调指南', bodyZh: readGuide('tts-deploy.md'), bodyEn: readGuide('tts-deploy.en.md') },
    { id: 'motion-import', title: '外部动作、舞蹈工程与 MMD 导入', bodyZh: readGuide('motion-import.md'), bodyEn: readGuide('motion-import.en.md') },
    { id: 'browser-extension', title: '浏览器扩展安装与隐私过滤', bodyZh: readGuide('browser-extension.md'), bodyEn: readGuide('browser-extension.en.md') },
  ];

  const notices = [
    {
      id: 'notice-welcome',
      tag: 'SYSTEM',
      date: new Date().toISOString().slice(0, 10),
      title: '终端指南与角色自助配置上线',
      titleEn: 'Terminal Codex & Character Self-Guided Setup',
      summary: '直接问角色「你都会干嘛 / 帮我配置 XX / 为什么没声音」，她会自动查手册和状态并给出直达按钮。',
      summaryEn: 'Ask the character what she can do, how to set up a feature, or why something failed—she checks live status and guides you step by step.',
      body: '按 `⌘K` / `Ctrl+K` 搜索任意功能，或在对话里直接让角色带你配置和排障。',
      bodyEn: 'Press `⌘K` / `Ctrl+K` to search any feature, or ask the character directly in chat.',
      docId: 'ai-chat',
    },
  ];
  return { index, entries, guides, notices };
}

function buildSite() {
  const viteBin = join(WEB_DIR, 'node_modules', '.bin', process.platform === 'win32' ? 'vite.cmd' : 'vite');
  execFileSync(viteBin, ['build', '--config', 'vite.codex.config.ts'], { cwd: WEB_DIR, stdio: 'inherit' });

  const codexHtml = join(OUT, 'codex.html');
  const indexHtml = join(OUT, 'index.html');
  if (existsSync(codexHtml)) renameSync(codexHtml, indexHtml);

  const { index, entries, guides, notices } = collectDocs();
  const payloadCore = { notices, entries, guides };
  const hash = createHash('sha256').update(JSON.stringify(payloadCore)).digest('hex').slice(0, 10);
  const updatedAt = new Date().toISOString();
  const version = `${updatedAt.slice(0, 10).replace(/-/g, '')}.${hash.slice(0, 6)}`;

  const bundle = { version, updated_at: updatedAt, ...payloadCore };
  const bundleJson = JSON.stringify(bundle);
  writeFileSync(join(OUT, 'codex-bundle.json'), bundleJson, 'utf8');

  const manifest = {
    version,
    updated_at: updatedAt,
    bundle_url: './codex-bundle.json',
    bundle_bytes: Buffer.byteLength(bundleJson, 'utf8'),
    entry_count: entries.length,
    guide_count: guides.length,
    notices: notices.map(({ id, tag, date, title, summary }) => ({ id, tag, date, title, summary })),
  };
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const llmsLines = [
    '# Agentic Complex Documentation',
    '',
    '> Desktop character companion for macOS and Windows with modular AI, voice, screen reading, live desktop collaboration, dance, and external agent integrations.',
    '',
    '## Feature Manual',
    ...index.groups.flatMap((g) => {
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
  writeFileSync(join(OUT, 'llms.txt'), llmsLines.join('\n') + '\n', 'utf8');

  const fullParts = [
    '# Agentic Complex — Complete User & Deployment Documentation',
    `Version: ${version}`,
    '',
    ...entries.map((e) => `## ${e.title} (${e.id})\n\n${e.body}`),
    ...guides.map((g) => `## Guide: ${g.title} (${g.id})\n\n${g.bodyZh}`),
  ];
  writeFileSync(join(OUT, 'llms-full.txt'), fullParts.join('\n\n---\n\n') + '\n', 'utf8');
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, '.nojekyll'), '', 'utf8');

  console.log(`CODEX-SITE ok version=${version} entries=${entries.length} bundle=${(Buffer.byteLength(bundleJson, 'utf8') / 1024).toFixed(1)}KB`);
}

buildSite();
