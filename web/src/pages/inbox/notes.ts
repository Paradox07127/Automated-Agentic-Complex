// A GitHub release's notes as a mail. The Markdown is text from the network: it leaves here as plain strings and https addresses, never as HTML.
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';

/** The kinds of section the page names in the app's own words. */
export type NoteKind = 'new' | 'changes' | 'fixes' | 'known';

export interface NoteSection {
  /** null: a heading of the note's own, shown as `title`. */
  kind: NoteKind | null;
  title: string;
  /** One entry of the section's list each: its text (`inline`), then on lines of their own its sub-entries. A table is one entry. */
  items: string[];
}

export interface Note {
  title: string;
  sections: NoteSection[];
  /** Entries in all sections but the known issues and the advice on updating. */
  count: number;
}

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold'; children: Inline[] }
  /** `issue`: an issue's number, drawn small. */
  | { kind: 'link'; url: string; issue: boolean; children: Inline[] };

const KINDS: ReadonlyArray<readonly [NoteKind, RegExp]> = [
  ['new', /^(这次可以试什么|新功能|what[’']s new|new)$/i],
  ['changes', /^(改动|changes)$/i],
  ['fixes', /^(修复|fixes)$/i],
  ['known', /^(已知问题|known issues)$/i],
];
const WHATS_NEW = /^what[’']s new$/i;
const DOWNLOAD = /^(下载|download)/i;
/** Advice on updating, not a change. */
const ADVICE = /^(before you update|更新前)/i;
/** A section written as one paragraph: `Fixes: one; two.` */
const RUN_IN = /^(改动|changes|修复|fixes|移除|removed)[:：]\s*(.+)$/i;
const MAIL_TITLE = /<!--\s*mail:([\s\S]*?)-->/;
/** Bold at an entry's start. */
const LEAD = /^\*\*(.+?)\*\*/;
const TITLE_LEADS = 3;

/** Chinese text can hold English names and an English note Chinese key names: the larger share decides. */
const isChinese = (text: string) => (text.match(/\p{Script=Han}/gu)?.length ?? 0) > (text.match(/[A-Za-z]{2,}/g)?.length ?? 0);

interface Block extends NoteSection {
  chinese: boolean;
  /** Lines outside any list. */
  lines: string[];
}

/** The body's sections in order, the download section left out. */
function blocks(body: string): Block[] {
  const text = body
    .replaceAll('\r\n', '\n')
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>/gi, '');
  const out: Block[] = [{ kind: null, title: '', items: [], lines: [], chinese: true }];
  let skip = 0;
  let english = false;
  let open = false;
  let table = false;
  /** The paragraph so far of a one-paragraph section the line before was part of. */
  let run = '';
  const split = (paragraph: string) => paragraph.split(/[;；]\s*/).filter(Boolean);
  const section = (title: string, items: string[]) =>
    void out.push({ kind: KINDS.find(([, re]) => re.test(title))?.[0] ?? null, title, items, lines: [], chinese: !english || /\p{Script=Han}/u.test(title) });
  for (const line of text.split('\n')) {
    const wrapped = run;
    run = '';
    const head = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (head) {
      const level = head[1]!.length;
      const title = head[2]!;
      if (skip > 0 && level > skip) continue;
      skip = DOWNLOAD.test(title) ? level : 0;
      if (skip > 0) continue;
      english ||= WHATS_NEW.test(title);
      section(title, []);
      open = false;
      table = false;
      continue;
    }
    // The second is a bullet whose picture was dropped.
    if (skip > 0 || /^\s*[-*+]\s*$/.test(line)) continue;
    const at = out.at(-1)!;
    if (line.startsWith('|')) {
      if (table) at.items.push(`${at.items.pop()}\n${line.trim()}`);
      else at.items.push(line.trim());
      table = true;
      open = false;
      continue;
    }
    table = false;
    const entry = /^ ?(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    const sub = /^\s{2,}(?:[-*+]|(\d+[.)]))\s+(.+)$/.exec(line);
    const words = line.trim();
    const runIn = open ? null : RUN_IN.exec(words);
    if (entry) {
      at.items.push(entry[1]!.trim());
      open = true;
    } else if (sub && at.items.length > 0) {
      at.items.push(`${at.items.pop()}\n${sub[1] ?? '-'} ${sub[2]!.trim()}`);
      open = true;
    } else if (words === '') {
      open = false;
    } else if (runIn) {
      run = runIn[2]!;
      section(runIn[1]!, split(run));
    } else if (wrapped) {
      run = `${wrapped} ${words}`;
      at.items = split(run);
    } else if (open || (at.items.length > 0 && /^\s/.test(line))) {
      at.items.push(`${at.items.pop()} ${words}`);
    } else if (!/^[-*_]{3,}$/.test(words)) at.lines.push(words);
  }
  // From What's new on a note is English but under a Chinese heading; before it, either. A heading of KINDS in Chinese decides alone.
  for (const b of out) b.chinese &&= (b.kind !== null && /\p{Script=Han}/u.test(b.title)) || isChinese([b.title, ...b.items, ...b.lines].map(plain).join(' '));
  return out;
}

/** How many of a section's entries are changes: a table is not one. */
export const changes = (items: readonly string[]): number => items.filter((i) => !i.startsWith('|')).length;

/** `name` is the release's own; `lang` picks the language, English where the note lacks it, else whatever it has. */
export function readNote(body: string, name: string, lang: UiLanguage): Note {
  const all = blocks(body);
  const listed = all.filter((b) => b.items.length > 0);
  // A note without a single list is shown paragraph by paragraph.
  const found = listed.length > 0 ? listed : all.filter((b) => b.lines.length > 0).map((b) => ({ ...b, items: b.lines }));
  const wanted = found.filter((b) => b.chinese === (lang === 'zh-Hans'));
  const english = found.filter((b) => !b.chinese);
  const picked = wanted.length > 0 ? wanted : english.length > 0 ? english : found;

  const [zh, en, ja] = (MAIL_TITLE.exec(body)?.[1] ?? '').split('|').map((s) => s.trim());
  const given = { 'zh-Hans': zh, en, ja }[lang] || en;
  const leads = picked.flatMap((b) => b.items.flatMap((i) => LEAD.exec(i)?.[1]?.replace(/[:：。.]$/, '') ?? [])).slice(0, TITLE_LEADS);
  return {
    title: given || leads.map(plain).join(picked[0]?.chinese ? '、' : ', ') || name,
    sections: picked.map(({ kind, title, items }) => ({ kind, title, items })),
    count: listed.length > 0 ? picked.reduce((n, b) => n + (b.kind === 'known' || ADVICE.test(b.title) ? 0 : changes(b.items)), 0) : 0,
  };
}

/** Bold, code, a bracketed issue reference with nothing else in the brackets, a link. */
const INLINE = /\*\*(.+?)\*\*|`([^`]+)`|[（(]\s*\[(#\d+)\]\((https:[^\s)]+)\)\s*[）)]|\[([^\]]+)\]\(([^\s)]+)\)/g;

/** One entry's text as pieces to draw. Only an https address becomes a link; any other keeps its words alone. */
export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  const say = (words: string) => void (words && out.push({ kind: 'text', text: words }));
  for (const m of text.matchAll(INLINE)) {
    say(text.slice(at, m.index));
    at = m.index + m[0].length;
    const label = m[3] ?? m[5];
    const url = m[4] ?? m[6];
    if (m[1]) out.push({ kind: 'bold', children: inline(m[1]) });
    else if (m[2]) out.push({ kind: 'code', text: m[2] });
    else if (label && url?.startsWith('https://')) out.push({ kind: 'link', url, issue: /^#\d+$/.test(label), children: inline(label) });
    else if (label) out.push(...inline(label));
  }
  say(text.slice(at));
  return out;
}

const words = (part: Inline): string => ('children' in part ? part.children.map(words).join('') : part.text);
/** The text of inline Markdown without its marks. */
const plain = (text: string): string => inline(text).map(words).join('');
