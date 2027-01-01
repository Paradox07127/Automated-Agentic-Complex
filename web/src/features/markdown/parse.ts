// Markdown to plain data: chat replies, the manual, notices and release notes read one syntax. Markdown.tsx draws it.

export type Piece =
  | string
  | { mark: 'code' | 'key' | 'url'; text: string }
  | { mark: 'strong' | 'em' | 'del'; of: Piece[] }
  | { mark: 'link'; href: string; of: Piece[] }
  | { mark: 'image'; src: string; alt: string }
  /** A formula's LaTeX, and the characters it stands for with their marks. */
  | { mark: 'math'; text: string; display: boolean; source: string }
  | { mark: 'br' };

export type Block =
  /** `level` counts from the text's `##`: 0, 1, 2. */
  | { kind: 'h'; level: 0 | 1 | 2; text: string }
  | { kind: 'rule' }
  | { kind: 'p'; text: string }
  /** `tone`: what its `[!NOTE]` line says; null without one. */
  | { kind: 'quote'; tone: 'note' | 'tip' | 'warn' | null; lines: string[] }
  | { kind: 'ul' | 'ol'; start: number; items: Array<{ done: boolean | null; blocks: Block[] }> }
  | { kind: 'code'; lang: string; code: string }
  /** A ```math block. */
  | { kind: 'math'; text: string; source: string }
  | { kind: 'table'; align: Array<'center' | 'right' | undefined>; head: string[]; rows: string[][] };

/** A bare web address; it stops before full-width punctuation and brackets. */
const BARE = /https?:\/\/[^\s<>"'`（）「」【】，。、；：！？]+/u;
/** A link target: no spaces, one level of parentheses may nest. */
const TARGET = String.raw`((?:[^()\s]|\([^()\s]*\))+)`;

// Formulas, as agentd reads them (agent/agentd/brain/markers.py; protocol/voice/formula-cases.json tests both): $$…$$, \[…\]
// and \(…\) run over line ends but not over a blank line; $…$ stays in its line, touches its marks, and is no amount (digits,
// then Chinese or Japanese) and no prose (outside braces, two words in a row, or a word, Han or kana and then a full-width sentence mark).
// The page alone also reads $$…$$ of Greek letters or mathematical signs, and a $…$ that closes before the `_` of italic text.
const CJK = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/u.source;
const HAN = /[\u3040-\u30ff\u3400-\u9fff]/u.source;
const STOP = '[，。、；：！？]';
const WORD = String.raw`(?:(?<![\\A-Za-z])[A-Za-z]{3}|${HAN})`;
const NO_MONEY = String.raw`(?![0-9][0-9.,%\/(~+\-\u2013\u2014BbKkMmTt \t]*(?:${CJK}|\([A-Za-z]{2}\$))`;
const NO_PROSE = String.raw`(?![^{}$\n]*?(?<![\\A-Za-z])(?:[A-Za-z]{3,} +[A-Za-z]{2,}|[A-Za-z]{2,} +[A-Za-z]{3,}))(?!(?:(?!${WORD})[^{}$\n])*${WORD}[^{}$\n]*${STOP})`;
/** What a `$` still arriving is not held back for: an amount and then a word, Han or kana, or a word and then a sentence mark or `/`. */
const NO_TEXT = String.raw`(?![0-9][0-9.,]*[BbKkMmTt]?[.,;:!?)*_~]*(?: *${HAN}| +(?:[A-Za-z] +)?[A-Za-z]{3})|[^{}$\n]*?(?<![\\A-Za-z])[A-Za-z]{3,}[.,;:!?/])`;
const IN_DOLLARS = String.raw`(?:\\[^\n]|[^$\\\n])`;
const IN_DISPLAY = String.raw`(?:\\[^$]|\\?\$(?!\$)|[^$\\\n]|\n(?![ \t]*\n))`;
const IN_BRACKETS = String.raw`(?:\\[^()\[\]]|[^\\\n]|\n(?![ \t]*\n))`;
const DOLLAR = String.raw`(?<![A-Za-z0-9$\\])\$`;
const DOLLARS = String.raw`(?<![$\\])\$\$(?![$]|[ \t]*(?:${STOP}|[）」』]|${HAN}[^{}$\\\n^=]*${STOP}))`;
const BRACKET = String.raw`(?<!\\)\\`;
/** One of these makes $$…$$ a formula, not two price marks. */
const MATH = String.raw`[A-Za-z0-9\\^_=\p{Script=Greek}±×÷\u2100-\u214f\u2200-\u22ff\u{1d400}-\u{1d7ff}]`;
/** $$…$$, \[…\], \(…\) and $…$; `group` opens the group around each one's LaTeX. */
const formulas = (group: '(' | '(?:') => [
  String.raw`${DOLLARS}(?=[^$]*${MATH})${group}${IN_DISPLAY}+?)\$\$(?!\$)`,
  String.raw`${BRACKET}\[${group}${IN_BRACKETS}+?)\\\]`,
  String.raw`${BRACKET}\(${group}${IN_BRACKETS}+?)\\\)`,
  String.raw`${DOLLAR}(?![\s$])${NO_MONEY}${NO_PROSE}${group}${IN_DOLLARS}+)(?<!\s)\$(?!(?!(?:st|nd|rd|th|s)(?![A-Za-z0-9_]))(?:[A-Za-z0-9]|_[A-Za-z0-9_]))`,
] as const;
const FORMULA = `(?:${formulas('(?:').join('|')})`;
/** The start of a formula that may run over line ends, up to the end of the text. */
const OPEN_BLOCK = String.raw`${DOLLARS}${IN_DISPLAY}*[\\$]?|(?<![$\\])\$\$|${BRACKET}(?:[(\[]${IN_BRACKETS}*\\?)?`;
/** The start of any formula at the end of a text still arriving; $…$ waits for what follows it. */
const OPEN = String.raw`${OPEN_BLOCK}|${DOLLAR}(?:(?![\s$])${NO_MONEY}${NO_PROSE}${NO_TEXT}${IN_DOLLARS}*(?:\\|\$[snrt]?[tdh]?)?)?`;
/** What stands between two marks: a formula whole, else any character of the line but `end`. */
const within = (end: string) => String.raw`(?:[^${end}$\\\n]|${FORMULA}|(?!${FORMULA})[$\\])`;
/** The same between two single marks, which an `open` formula may hold itself. */
const withinOne = (end: string, open: string) => `(?:(?!(?:${open})$)${within(end)})`;
const [IN_2_DOLLARS, IN_SQUARE, IN_ROUND, IN_1_DOLLAR] = formulas('(');
/** The line ends around a formula on lines of its own. */
const ABOVE = String.raw`(?:\n[ \t]*){0,3}`;
const BELOW = String.raw`(?:[ \t]*\n)?`;
/** One inline mark: code, formula, `\$`, image, link, bold, strikethrough, italic (* or _), `{key:…}`, a bare web address, `<br>`;
 *  first, the formula the text leaves `open`. */
const inline = (open: string) => new RegExp(
  [
    /`([^`\n]+)`/u.source,
    `(${ABOVE}(?:${open})$)`,
    `${ABOVE}${IN_2_DOLLARS}${BELOW}`,
    `${ABOVE}${IN_SQUARE}${BELOW}`,
    IN_ROUND,
    IN_1_DOLLAR,
    /(?<!\\)\\\$/u.source,
    String.raw`!\[([^\]\n]*)\]\(${TARGET}\)`,
    String.raw`\[(?=[^\n]*?\]\()(${within('\\]')}+)\]\(${TARGET}\)`,
    String.raw`\*\*(${within('*')}+?)\*\*`,
    `~~(${within('~')}+?)~~`,
    String.raw`\*(?!\s)(${withinOne('*', open)}+?)\*`,
    String.raw`(?<![\p{L}\p{N}_])_(${withinOne('_', open)}+?)_(?![\p{L}\p{N}_])`,
    /\{key:([\w.]+)\}/u.source,
    `(${BARE.source})`,
    /<br ?\/?>/u.source,
  ].join('|'),
  'giu',
);
const INLINE = inline('(?!)');
const ARRIVING = inline(OPEN);
/** A line that the next one may go on with. */
const UNENDED = inline(OPEN_BLOCK);
const FORMULA_AT = new RegExp(`^${FORMULA}`, 'iu');
const FORMULAS = new RegExp(FORMULA, 'giu');
const BARE_AT = new RegExp(`^${BARE.source}`, 'iu');
/** What may follow the only address on a line: sentence punctuation. */
const SENTENCE_END = /^[.,;:!?)\]。，、；：！？」』）】]*$/u;
/** A list entry: its indent, its number when it has one, its text; `s` keeps a U+2028 or U+2029 that \s let in. */
const ENTRY = /^(\s*)(?:[-*+]|(\d+)[.)])\s+(.*)$/s;
const TASK = /^\[([ xX])\]\s+/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const HEADING = /^\s*(#{1,6})\s+(.*)$/s;
const FENCE = /^\s*```([^`]*)$/;
const FENCE_END = /^\s*```\s*$/;
const QUOTE = /^\s*>\s?(.*)$/s;
const CALLOUT_TAG = /^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]\s*(.*)$/i;

/** How deep lists may nest; a mark below that is text. */
const NEST = 20;

/** Whether `line` opens a ``` block, or closes the open one. */
export const fenceFlips = (line: string, open: boolean) => (open ? FENCE_END : FENCE).test(line);

const count = (text: string, ch: string) => text.split(ch).length - 1;

/** The address without the sentence punctuation after it; a closing bracket stays when its opener is inside. */
function trimUrl(url: string) {
  let end = url.length;
  for (;;) {
    const head = url.slice(0, end);
    const ch = head.slice(-1);
    if (ch !== '' && '.,;:!?'.includes(ch)) end -= 1;
    else if ((ch === ')' && count(head, ')') > count(head, '(')) || (ch === ']' && count(head, ']') > count(head, '['))) end -= 1;
    else return head;
  }
}

/** The address a line holds alone, with at most sentence punctuation after it; null for any other line. */
export function lineUrl(line: string): string | null {
  const text = line.trim();
  const found = BARE_AT.exec(text)?.[0];
  if (!found) return null;
  const url = trimUrl(found);
  return SENTENCE_END.test(text.slice(url.length)) ? url : null;
}

/** `text` in pieces; of a text still `arriving`, a formula whose end has not come is left out. */
export function pieces(text: string, arriving = false): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const m of text.matchAll(arriving ? ARRIVING : INLINE)) {
    const [whole, code, open, dollars, square, round, dollar, alt, src, label, href, bold, strike, star, under, key, bare] = m;
    const tex = dollars ?? square ?? round ?? dollar;
    const url = bare && trimUrl(bare);
    if (m.index > at) out.push(text.slice(at, m.index));
    at = m.index + (url || whole).length;
    if (open != null) continue;
    if (code != null) out.push({ mark: 'code', text: code });
    else if (tex != null) out.push({ mark: 'math', text: tex, display: dollars != null || square != null, source: whole.trim() });
    else if (whole === '\\$') out.push('$');
    else if (src != null) out.push({ mark: 'image', src, alt: alt! });
    else if (label != null) out.push({ mark: 'link', href: href!, of: pieces(label) });
    else if (bold != null) out.push({ mark: 'strong', of: pieces(bold) });
    else if (strike != null) out.push({ mark: 'del', of: pieces(strike) });
    else if (star != null || under != null) out.push({ mark: 'em', of: pieces((star ?? under)!) });
    else if (key != null) out.push({ mark: 'key', text: key });
    else out.push(url ? { mark: 'url', text: url } : { mark: 'br' });
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** The words of `pieces` without their marks. */
export const plain = (of: readonly Piece[]): string =>
  of.map((p) => (typeof p === 'string' ? p : 'of' in p ? plain(p.of) : 'text' in p ? p.text : 'alt' in p ? p.alt : ' ')).join('');

/** A row's cells; a `|` in a formula parts none. */
const cellsOf = (line: string) => line.replace(FORMULAS, (formula) => formula.replaceAll('|', '\0')).trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\||\0/g, '|'));

/** The divider row under `lines[i]` when a table starts there: two or more cells, and a divider cell under each. */
function dividerAt(lines: readonly string[], i: number): string[] | null {
  if (!lines[i]!.includes('|') || !lines[i + 1]?.includes('-')) return null;
  const divider = cellsOf(lines[i + 1]!);
  return divider.length >= 2 && divider.length === cellsOf(lines[i]!).length && divider.every((c) => /^:?-+:?$/.test(c)) ? divider : null;
}

const indentOf = (line: string) => /^\s*/.exec(line)![0].replace(/\t/g, '    ').length;
const isText = (line: string) => line.trim() !== '' && ![HEADING, RULE, QUOTE, ENTRY].some((re) => re.test(line));

/** The line that ends the formula `lines[from]` leaves open; `from` when it leaves none open. */
function formulaEnd(lines: readonly string[], from: number) {
  let end = from;
  let line = lines[from]!;
  for (;;) {
    const open = /\$\$|\\[([]/.test(line) ? [...line.matchAll(UNENDED)].at(-1)?.[2] : undefined;
    if (!open) return end;
    const mark = open.startsWith('$') ? /\$\$/ : /(?<!\\)(?:\\\\)*\\[()[\]]/;
    let to = end + 1;
    while (lines[to]?.trim() && !mark.test(lines[to]!)) to += 1;
    const rest = [open, ...lines.slice(end + 1, to + 1)].join('\n');
    const formula = FORMULA_AT.exec(rest)?.[0];
    if (!formula) return end;
    end = to;
    line = rest.slice(formula.length);
  }
}

/** The list that starts at `lines[from]`, and the line after it. What stands deeper than an entry's mark belongs to the entry. */
function listAt(lines: readonly string[], from: number, nested: number): { list: Block; next: number } {
  const [, , number] = ENTRY.exec(lines[from]!)!;
  const depth = indentOf(lines[from]!);
  const items: string[][] = [];
  const entryHere = (line: string) => {
    const mark = indentOf(line) <= depth && !RULE.test(line) ? ENTRY.exec(line) : null;
    return mark && !mark[2] === !number ? mark[3]! : null;
  };
  let i = from;
  while (i < lines.length) {
    // Blank lines end the list unless an entry or an entry's own text follows.
    let after = i;
    while (after < lines.length && !lines[after]!.trim()) after += 1;
    const line = lines[after];
    if (line === undefined) break;
    const own = items.length > 0 && indentOf(line) > depth;
    const text = own ? line : entryHere(line);
    if (text === null) break;
    if (own) items.at(-1)!.push(...lines.slice(i, after), line);
    else items.push([text]);
    i = formulaEnd(lines, after) + 1;
    items.at(-1)!.push(...lines.slice(after + 1, i));
  }
  return {
    list: {
      kind: number ? 'ol' : 'ul',
      start: Number(number ?? 1),
      items: items.map(([first, ...rest]) => {
        const task = TASK.exec(first!);
        const own = rest.reduce((least, l) => (l.trim() ? Math.min(least, l.length - l.trimStart().length) : least), Infinity);
        return { done: task && task[1] !== ' ', blocks: parseBlocks([task ? first!.slice(task[0].length) : first!, ...rest.map((l) => l.slice(own))], nested + 1) };
      }),
    },
    next: i,
  };
}

export function parseBlocks(text: string | readonly string[], nested = 0): Block[] {
  const lines = typeof text === 'string' ? text.split('\n') : text;
  const out: Block[] = [];
  let i = 0;
  let unclosed = false;
  /** `i` and the lines after it while they hold. */
  const run = (holds: (line: string, at: number) => boolean) => {
    const from = i;
    for (i += 1; i < lines.length && holds(lines[i]!, i); i += 1);
    return lines.slice(from, i);
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = unclosed ? null : FENCE.exec(line);
    if (fence) {
      let end = i + 1;
      while (end < lines.length && !FENCE_END.test(lines[end]!)) end += 1;
      // An open fence stays text.
      unclosed = end === lines.length;
      if (!unclosed) {
        const lang = fence[1]!.trim();
        const code = lines.slice(i + 1, end).join('\n').trimEnd();
        out.push(lang === 'math' ? { kind: 'math', text: code, source: lines.slice(i, end + 1).join('\n') } : { kind: 'code', lang, code });
        i = end + 1;
        continue;
      }
    }
    const heading = HEADING.exec(line);
    const divider = dividerAt(lines, i);
    if (!line.trim()) i += 1;
    else if (heading) {
      out.push({ kind: 'h', level: Math.min(Math.max(heading[1]!.length - 2, 0), 2) as 0 | 1 | 2, text: heading[2]! });
      i += 1;
    } else if (RULE.test(line)) {
      out.push({ kind: 'rule' });
      i += 1;
    } else if (QUOTE.test(line)) {
      const quoted = run((l) => QUOTE.test(l)).map((l) => QUOTE.exec(l)![1]!);
      const tag = CALLOUT_TAG.exec(quoted[0]!);
      const name = tag?.[1]!.toUpperCase();
      out.push({
        kind: 'quote',
        tone: !tag ? null : name === 'WARNING' || name === 'CAUTION' ? 'warn' : name === 'TIP' ? 'tip' : 'note',
        lines: tag ? [...(tag[2] ? [tag[2]] : []), ...quoted.slice(1)] : quoted,
      });
    } else if (nested < NEST && ENTRY.test(line)) {
      const { list, next } = listAt(lines, i, nested);
      out.push(list);
      i = next;
    } else if (divider) {
      const align = divider.map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' as const : 'right' as const) : undefined));
      const [head, , ...rows] = run((l, at) => at === i + 1 || (l.includes('|') && isText(l))).map(cellsOf);
      out.push({ kind: 'table', align, head: head!, rows });
    } else {
      let end = formulaEnd(lines, i);
      out.push({ kind: 'p', text: run((l, at) => {
        if (at <= end) return true;
        if (!isText(l) || (!unclosed && FENCE.test(l)) || dividerAt(lines, at)) return false;
        end = formulaEnd(lines, at);
        return true;
      }).join('\n') });
    }
  }
  return out;
}
