// The announcements built in from docs/notices, and those the website adds.
import type { CodexNotice } from './types';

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

/** The built-in notices with the website's, newest first; a built-in one wins over its copy from the website. */
export const noticesWith = (online: readonly CodexNotice[] = []): CodexNotice[] =>
  [...new Map([...online, ...BUILTIN_NOTICES].map((n) => [n.id, n])).values()].sort((a, b) => b.date.localeCompare(a.date));
