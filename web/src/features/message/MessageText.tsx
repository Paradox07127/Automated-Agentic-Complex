import type { ReactNode } from 'react';
import { MessageCode } from './MessageCode';
import { LinkCard, MessageImage, MessageLink, webUrl } from './LinkConfirm';
import styles from './Message.module.css';

const KEYWORD = /(~\/[^\s，。、「」]+|[\w-]+\.(?:md|csv|swift|json|log)|\b[A-Z][a-z]+[A-Z][A-Za-z]+\b)/;
/** A bare web address; it stops before full-width punctuation and brackets. */
const BARE = /https?:\/\/[^\s<>"'`（）「」【】，。、；：！？]+/u;
/** A link target: no spaces, one level of parentheses may nest. */
const TARGET = String.raw`((?:[^()\s]|\([^()\s]*\))+)`;
/** One inline mark: code, image, link, bold, strikethrough, italic (* or _), or a bare web address. */
const INLINE = new RegExp(
  [
    /(`[^`\n]+`)/u.source,
    String.raw`!\[([^\]\n]*)\]\(${TARGET}\)`,
    String.raw`\[([^\]\n]+)\]\(${TARGET}\)`,
    /\*\*([^*\n]+?)\*\*/u.source,
    /~~([^~\n]+?)~~/u.source,
    /\*([^*\s][^*\n]*?)\*/u.source,
    /(?<![\p{L}\p{N}_])_([^_\n]+?)_(?![\p{L}\p{N}_])/u.source,
    `(${BARE.source})`,
  ].join('|'),
  'giu',
);
const BARE_AT = new RegExp(`^${BARE.source}`, 'iu');
/** What may follow the only address on a line: sentence punctuation. */
const SENTENCE_END = /^[.,;:!?)\]。，、；：！？」』）】]*$/u;
/** The only pictures that load: the app's CSP allows no other source. */
const PICTURE = /^(?:data:image\/|blob:|agentic-complex-ui:)/i;
const BULLET = /^\s*[-*+]\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;
/** A list item: indent, ordered number (absent for a bullet), its text. */
const ITEM = /^(\s*)(?:[-*+]|(\d+)[.)])\s+(.*)$/;
const TASK = /^\[([ xX])\]\s+/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const HEADING = /^#{1,6}\s+/;
const QUOTE = /^\s*>\s?/;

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
function lineUrl(line: string) {
  const text = line.trim();
  const found = BARE_AT.exec(text)?.[0];
  if (!found) return null;
  const url = trimUrl(found);
  return SENTENCE_END.test(text.slice(url.length)) && webUrl(url) ? url : null;
}

function words(text: string, key: string) {
  return text.split(KEYWORD).map((word, j) => (j % 2 ? <span key={`${key}-${j}`} className={styles.kw}>{word}</span> : word));
}

/** Inline marks; without `live` (the desktop bubble) links and images stay their words. */
function inline(text: string, live: boolean, key = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const k = `${key}-${m.index}`;
    let whole = m[0];
    const [, code, alt, src, label, href, bold, strike, star, under, bare] = m;
    if (bare) whole = trimUrl(bare);
    out.push(...words(text.slice(at, m.index), `${k}w`));
    at = m.index + whole.length;
    if (code) out.push(<code className={styles.kw} key={k}>{code.slice(1, -1)}</code>);
    else if (src != null) out.push(live && PICTURE.test(src) ? <MessageImage key={k} src={src} alt={alt ?? ''} /> : live && webUrl(src) ? <LinkCard key={k} href={src} /> : (alt ?? ''));
    else if (label != null) out.push(live && webUrl(href!) ? <MessageLink key={k} href={href!}>{inline(label, false, k)}</MessageLink> : <span key={k}>{inline(label, live, k)}</span>);
    else if (bold != null) out.push(<strong key={k}>{inline(bold, live, k)}</strong>);
    else if (strike != null) out.push(<del key={k}>{inline(strike, live, k)}</del>);
    else if (star != null || under != null) out.push(<em key={k}>{inline((star ?? under)!, live, k)}</em>);
    else out.push(live && webUrl(whole) ? <MessageLink key={k} href={whole}>{whole}</MessageLink> : whole);
  }
  out.push(...words(text.slice(at), `${key}-end`));
  return out;
}

/** Inline text as it reads, without its marks. */
function plain(text: string): string {
  return text.replace(INLINE, (whole, code?: string, alt?: string, _src?: string, label?: string, _href?: string, ...marked: Array<string | undefined>) => {
    const inner = label ?? marked.slice(0, 4).find((part) => part != null);
    return code ? code.slice(1, -1) : alt ?? (inner != null ? plain(inner) : whole);
  });
}

function tableCells(line: string) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

function markdownTable(lines: string[], key: string, live: boolean) {
  if (lines.length < 2 || !lines[0]?.includes('|')) return null;
  const [header, divider, ...rows] = lines.map(tableCells);
  if (!header || !divider || header.length < 2 || divider.length !== header.length || !divider.every((cell) => /^:?-+:?$/.test(cell))) return null;
  if (!rows.every((cells) => cells.length === header.length)) return null;
  return (
    <div className={styles.messageTable} key={key}>
      <table>
        <thead><tr>{header.map((cell, index) => <th key={index} scope="col">{inline(cell, live)}</th>)}</tr></thead>
        <tbody>{rows.map((cells, row) => <tr key={row}>{cells.map((cell, col) => <td key={col}>{inline(cell, live)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/** Which block a line belongs to. */
function kindOf(line: string, live: boolean): 'heading' | 'list' | 'quote' | 'rule' | 'url' | 'text' {
  if (HEADING.test(line)) return 'heading';
  if (RULE.test(line)) return 'rule';
  if (BULLET.test(line) || NUMBERED.test(line)) return 'list';
  if (QUOTE.test(line)) return 'quote';
  if (live && lineUrl(line)) return 'url';
  return 'text';
}

/** List lines as nested lists: an item indented past the one above it goes in that item's list; a change between bullets
 *  and numbers at one depth starts a new list. */
function lists(lines: string[], live: boolean, key: string): ReactNode[] {
  const items = lines.map((line) => {
    const [, indent = '', n, text = ''] = ITEM.exec(line)!;
    return { indent: indent.replace(/\t/g, '    ').length, n: n == null ? null : Number(n), text };
  });
  let i = 0;
  const list = (depth: number): ReactNode => {
    const first = items[i]!;
    const ordered = first.n != null;
    const id = `${key}-${i}`;
    const lis: ReactNode[] = [];
    while (i < items.length && items[i]!.indent >= depth && (items[i]!.n != null) === ordered) {
      const item = items[i]!;
      const k = `${key}-${i}`;
      i += 1;
      const kids: ReactNode[] = [];
      while (i < items.length && items[i]!.indent > item.indent) kids.push(list(items[i]!.indent));
      const task = TASK.exec(item.text);
      const text = task ? item.text.slice(task[0].length) : item.text;
      lis.push(
        <li key={k}>
          {task && <input type="checkbox" className={styles.task} checked={task[1] !== ' '} aria-label={plain(text)} readOnly disabled />}
          {inline(text, live, k)}
          {kids}
        </li>,
      );
    }
    return ordered ? <ol key={id} start={first.n !== 1 ? first.n! : undefined}>{lis}</ol> : <ul key={id}>{lis}</ul>;
  };
  const out: ReactNode[] = [];
  while (i < items.length) out.push(list(items[i]!.indent));
  return out;
}

/** Whether a table starts at line `i`: a row with a pipe over a divider row. */
const tableAt = (lines: string[], i: number) => lines[i]!.includes('|') && markdownTable(lines.slice(i, i + 2), '', false) !== null;

function paragraph(text: string, key: string, live: boolean) {
  const lines = text.split('\n');
  const groups: Array<{ kind: ReturnType<typeof kindOf> | 'table'; lines: string[] }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (tableAt(lines, i)) {
      const width = tableCells(lines[i]!).length;
      let end = i + 2;
      while (end < lines.length && lines[end]!.includes('|') && tableCells(lines[end]!).length === width && kindOf(lines[end]!, live) === 'text') end += 1;
      groups.push({ kind: 'table', lines: lines.slice(i, end) });
      i = end - 1;
      continue;
    }
    const line = lines[i]!;
    const kind = kindOf(line, live);
    const last = groups.at(-1);
    if (last && last.kind === kind && kind !== 'heading' && kind !== 'url' && kind !== 'rule') last.lines.push(line);
    else groups.push({ kind, lines: [line] });
  }
  return groups.map(({ kind, lines }, index) => {
    const id = `${key}-${index}`;
    const first = lines[0] ?? '';
    if (kind === 'table') return markdownTable(lines, id, live) ?? <div key={id}>{inline(lines.join('\n'), live, id)}</div>;
    if (kind === 'heading') return <strong className={styles.messageHeading} key={id}>{inline(first.replace(HEADING, ''), live, id)}</strong>;
    if (kind === 'rule') return <hr className={styles.messageRule} key={id} />;
    if (kind === 'url') return <LinkCard key={id} href={lineUrl(first)!} />;
    if (kind === 'list') return lists(lines, live, id);
    if (kind === 'quote') return <blockquote key={id}>{inline(lines.map((l) => l.replace(QUOTE, '')).join('\n'), live, id)}</blockquote>;
    return <div key={id}>{inline(lines.join('\n'), live, id)}</div>;
  });
}

/** A reply's last paragraph still arriving, as one inline run; what lies between fences stays plain, so an open fence makes
 *  no link or picture. */
function arriving(text: string, live: boolean, cut: number) {
  const parts = text.split(/^```/m);
  return parts.flatMap((part, i) => (i % 2 ? [`\`\`\`${part}${i < parts.length - 1 ? '```' : ''}`] : inline(part, live, `s${cut}-${i}`)));
}

/** Whether a ``` block is still open at the end: one opens on a line starting ``` and closes only as blocks() closes it. */
function fenceOpen(text: string) {
  let open = false;
  for (const line of text.split('\n')) if (open ? /^```[ \t]*$/.test(line) : line.startsWith('```')) open = !open;
  return open;
}

/** A reply still arriving: the paragraphs before its last blank line drawn as blocks (code without copy buttons), the rest
 *  as it arrives; all of it as it arrives while a fence before that line is still open. */
function streamed(text: string, live: boolean) {
  const cut = text.lastIndexOf('\n\n');
  if (cut < 0 || fenceOpen(text.slice(0, cut))) return arriving(text, live, 0);
  return [...blocks(text.slice(0, cut), live, false), ...arriving(text.slice(cut), live, cut)];
}

function blocks(text: string, live: boolean, copy: boolean) {
  return text.split(/^```[^\n]*\n([\s\S]*?)^```[ \t]*$/gm).map((section, i) => i % 2
    ? live && copy ? <MessageCode code={section.trimEnd()} key={i} /> : <pre className={styles.messageCode} key={i}><code>{section.trimEnd()}</code></pre>
    : section.replace(/^(?:[ \t]*\n)+|\s+$/g, '').split(/\n\s*\n/).filter(Boolean).map((p, j) => paragraph(p, `${i}-${j}`, live)));
}

/** A reply's blocks; while it streams, one inline run, so an open fence stays text. Without `live` there are no copy buttons and links and images stay words. */
export function messageBlocks(text: string, streaming?: boolean, live = true) {
  text = text.replace(/\r\n?/g, '\n');
  if (streaming) return streamed(text, live);
  return blocks(text, live, true);
}

/** Structured text and code; raw HTML stays text, and only http(s) addresses become links. */
export function MessageText({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className={styles.text} aria-live={streaming ? 'polite' : undefined}>
      {messageBlocks(text, streaming)}
      {streaming && <span className={styles.cursor} aria-hidden="true" />}
    </div>
  );
}
