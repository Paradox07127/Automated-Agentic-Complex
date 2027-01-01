// A GitHub release's notes as a mail. Hidden comments in the Markdown name the mail's title and where each language's part starts.
// A part may stand inside its comment (`<!-- lang:ja`, the text, a line `-->`): then only the app shows it.
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';

export interface Note {
  title: string;
  /** Markdown. */
  text: string;
  /** Top-level list entries but those of the known issues and the advice on updating. */
  count: number;
}

const MAIL = /<!--\s*mail:([\s\S]*?)-->/;
const LANG = /<!--\s*lang:(zh|en|ja)\s*(?:-->|$)/gm;
const HEADING = /^(#{1,6})\s+(.+)$/;
const DOWNLOAD = /^(下载|download|ダウンロード)/i;
const NOT_CHANGES = /^(已知问题|known issues|既知の問題|before you update|更新前|更新する前)/i;

/** The title for `lang` in the note's `<!-- mail: zh | en | ja -->`; English where the language is missing, `name` (the release's own) without one. */
export function noteTitle(body: string, name: string, lang: UiLanguage): string {
  const [zh, en, ja] = (MAIL.exec(body)?.[1] ?? '').split('|').map((s) => s.trim());
  return { 'zh-Hans': zh, en, ja }[lang] || en || name;
}

/** The part for `lang`, else the English one, else the first; a body without marks whole. */
function partOf(body: string, lang: UiLanguage): string {
  const marks = [...body.matchAll(LANG)];
  const of = (id: string) => marks.findIndex((m) => m[1] === id);
  const at = [of(lang === 'zh-Hans' ? 'zh' : lang), of('en'), 0].find((i) => i >= 0)!;
  const mark = marks[at];
  if (!mark) return body;
  const part = body.slice(mark.index + mark[0].length, marks[at + 1]?.index);
  return mark[0].endsWith('-->') ? part : part.split(/^-->/m)[0]!;
}

export function readNote(body: string, name: string, lang: UiLanguage): Note {
  const kept: string[] = [];
  let skip = 0;
  let counts = true;
  let count = 0;
  const text = partOf(body.replaceAll('\r\n', '\n'), lang).replace(/<!--[\s\S]*?(-->|$)|!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>/gi, '');
  for (const line of text.split('\n')) {
    const [, marks, title] = HEADING.exec(line) ?? [];
    if (marks && title && !(skip > 0 && marks.length > skip)) {
      skip = DOWNLOAD.test(title) ? marks.length : 0;
      counts = !NOT_CHANGES.test(title);
    }
    if (skip > 0) continue;
    kept.push(line);
    if (counts && /^(?:[-*]|\d+\.)\s+\S/.test(line)) count += 1;
  }
  return { title: noteTitle(body, name, lang), text: kept.join('\n').trim(), count };
}
