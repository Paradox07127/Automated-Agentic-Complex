// Reads docs/ in place: which page a file becomes, and what its links, placeholders and markers turn into.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
export const DOCS = join(REPO, 'docs');

const { urls } = JSON.parse(readFileSync(join(REPO, 'protocol/ids.json'), 'utf8'));
export const GITHUB = urls.update_repo;
export const SITE = new URL(urls.docs_site).origin;
export const BASE = new URL(urls.docs_site).pathname;

const isEnglish = (rel) => rel.endsWith('.en.md');
const isNotice = (rel) => rel.startsWith('notices/');
// docs/README.md is the index GitHub shows; the site has docs/index.md in its place.
const isGithubIndex = (rel) => /^README(\.en)?\.md$/.test(rel);

/** Site page of a file under docs/: `x.md` is `x`, `x.en.md` is `en/x`, a README is its directory's page. */
export function pageId(rel) {
  const id = rel.replace(/(\.en)?\.md$/, '').replace(/(^|\/)README$/, '$1index').replace(/\/index$/, '');
  if (!isEnglish(rel)) return id;
  return id === 'index' ? 'en' : `en/${id}`;
}

export function pageFiles() {
  return readdirSync(DOCS, { recursive: true, encoding: 'utf8' })
    .map((file) => file.split(sep).join('/'))
    .filter((rel) => rel.endsWith('.md') && !isGithubIndex(rel) && !isNotice(rel))
    .sort();
}

const pageUrl = (id) => `${BASE}/${id === 'index' ? '' : `${id}/`}`;

/** Front matter (`key: value` lines, all optional) and the text after it. */
export function readDoc(rel) {
  const text = readFileSync(join(DOCS, rel), 'utf8').replace(/\r\n/g, '\n');
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const head = {};
  for (const line of front ? front[1].split('\n') : []) {
    const m = /^([a-zA-Z_]+): (.+)$/.exec(line);
    if (!m) throw new Error(`docs/${rel}: front matter line is not "key: value": ${line}`);
    head[m[1]] = m[2].trim();
  }
  return { head, body: text.slice(front ? front[0].length : 0).trim() };
}

/** `{key:…}` name → its label in one language, from the table in docs/manual/README.md. */
function keyLabels(en) {
  const label = (cell) => {
    const key = cell.trim().replace(/^按住/, '');
    if (key === '未设置') return en ? 'not set' : key;
    return `<kbd>${en ? key.replace('右侧', 'Right') : key}</kbd>`;
  };
  const labels = new Map();
  for (const [, key, mac, win] of readDoc('manual/README.md').body.matchAll(/^\| `\{key:(\w+)\}` \|[^|]+\|([^|]+)\|([^|]+)\|$/gm)) {
    if (mac === win) labels.set(key, label(mac));
    else labels.set(key, en ? `${label(mac)} (Windows: ${label(win)})` : `${label(mac)}（Windows：${label(win)}）`);
  }
  return labels;
}

/** Where a link in `rel` leads: a site page, or the file on GitHub. Throws when the target does not exist. */
function linkUrl(rel, href, hash) {
  const target = resolve(DOCS, dirname(rel), decodeURI(href));
  if (!existsSync(target)) throw new Error(`docs/${rel}: link to a missing file: ${href}`);
  const to = relative(DOCS, target).split(sep).join('/');
  if (to.startsWith('images/')) return { url: `${BASE}/${to}` };
  if (to.startsWith('../') || !to.endsWith('.md') || isNotice(to)) {
    return { url: `${GITHUB}/blob/main/${relative(REPO, target).split(sep).join('/')}${hash}` };
  }
  let id = pageId(isGithubIndex(to) ? to.replace('README', 'index') : to);
  // An English page links to the English address of a page that exists only in Chinese; Starlight serves the Chinese text there.
  if (isEnglish(rel) && !isEnglish(to) && !existsSync(target.replace(/\.md$/, '.en.md'))) id = `en/${id}`;
  return { url: pageUrl(id) + hash, id };
}

const ASIDES = { NOTE: 'note', TIP: 'tip', IMPORTANT: 'note', WARNING: 'caution', CAUTION: 'danger' };
// Fenced blocks and inline code, which stay as they are.
const CODE = /(^[ \t]*```[\s\S]*?^[ \t]*```|`[^`\n]+`)/m;
// Bold text; Markdown itself does not see it between CJK characters when it starts or ends with punctuation (`在**「设置」**页`).
const BOLD = new RegExp(CODE.source + /|\*\*(?=\S)((?:`[^`\n]+`|[^*`\n])+?)(?<=\S)\*\*/.source, 'gm');

/** Text of a docs file as Starlight Markdown, with the anchors it links to (`{ id, hash }`). */
export function siteMarkdown(rel, text) {
  const keys = keyLabels(isEnglish(rel));
  const anchors = [];
  const markdown = text
    .replace(/^<!-- web -->\n/gm, '')
    .replace(/^> \[!([A-Z]+)\]\n((?:>.*(?:\n|$))+)/gm, (_, kind, quote) => `:::${ASIDES[kind]}\n${quote.replace(/^> ?/gm, '').trimEnd()}\n:::\n`)
    .replace(BOLD, (all, code, bold) => (bold ? `<strong>${bold}</strong>` : all))
    .split(CODE)
    .map((part, i) => {
      if (i % 2) return part;
      return part
        .replace(/\[([^\]\n]+)\]\(app:[^)\s]*\)/g, '<strong>$1</strong>')
        .replace(/\{key:(\w+)\}( ?)/g, (_, key, space) => {
          const label = keys.get(key);
          if (!label) throw new Error(`docs/${rel}: {key:${key}} is not in the table of docs/manual/README.md`);
          return label.endsWith('）') ? label : label + space;
        })
        .replace(/\]\((?![a-z][a-z0-9+.-]*:)([^)#\s]*)(#[^)\s]*)?\)/g, (_, href, hash = '') => {
          const { url, id } = href ? linkUrl(rel, href, hash) : { url: hash, id: pageId(rel) };
          if (hash && id) anchors.push({ id, hash: decodeURIComponent(hash.slice(1)) });
          return `](${url})`;
        });
    })
    .join('');
  return { markdown, anchors };
}

const NOTICE_TAGS = ['SYSTEM', 'GUIDE', 'RELEASE'];

/** The announcements in docs/notices, newest first, in the shape of the codex bundle. */
export function readNotices() {
  return readdirSync(join(DOCS, 'notices'))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => {
      const rel = `notices/${name}`;
      const { head, body } = readDoc(rel);
      const texts = body.split('\n<!-- en -->\n').map((text) => {
        siteMarkdown(rel, text);
        const [summary, ...rest] = text.trim().split('\n\n');
        return { summary, body: rest.join('\n\n') || summary };
      });
      const { id, tag, date, title, titleEn, banner, bannerEn, min_version, max_version } = head;
      if (!id || !title || !titleEn || !NOTICE_TAGS.includes(tag)) throw new Error(`docs/${rel}: needs id, tag, title and titleEn`);
      if (!name.startsWith(`${date}-`)) throw new Error(`docs/${rel}: date differs from the file name`);
      if (texts.length !== 2 || !texts.every((text) => text.summary)) throw new Error(`docs/${rel}: needs a Chinese and an English text`);
      for (const version of [min_version, max_version]) {
        if (version && !/^\d+\.\d+\.\d+(-\d+\.\d+)?$/.test(version)) throw new Error(`docs/${rel}: ${version} is no app version`);
      }
      const [zh, en] = texts;
      return {
        id, tag, date, title, titleEn,
        summary: zh.summary, summaryEn: en.summary,
        body: zh.body, bodyEn: en.body,
        ...(banner ? { banner } : {}),
        ...(bannerEn ? { bannerEn } : {}),
        ...(min_version ? { min_version } : {}),
        ...(max_version ? { max_version } : {}),
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}
