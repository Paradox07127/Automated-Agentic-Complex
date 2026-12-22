import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { NavTarget } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { Kbd } from '../../ui';
import { imageUrl } from './images';
import { appTarget, imageWebUrl, leads, webUrlOf } from './links';
import styles from './MarkdownView.module.css';

const INLINE = /(`[^`\n]+`)|\*\*([^*\n]+?)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|\{key:([\w.]+)\}|~~([^~\n]+)~~|!\[([^\]\n]*)\]\((?:\.\.\/)+images\/([\w.-]+)\)|\*(?=\S)([^*\n]+?)(?<=\S)\*|<br ?\/?>/g;
/** A list entry: its indent, its number when it has one, its text. */
const ENTRY = /^(\s*)(?:[-*]|(\d+)\.)\s+(.*)$/;
const RULE = /^(?:-{3,}|\*{3,})$/;
const HEADING = /^(#{1,4})\s+(.*)$/;
const FENCE = /^```([a-zA-Z0-9_-]*)\s*$/;
const QUOTE = /^>\s?(.*)$/;
const CALLOUT_TAG = /^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]\s*(.*)$/i;

/** What a text's links and `{key:…}` names do where it is shown. */
export interface MarkdownPlace {
  /** Whether a `[text](x.md)` link names an entry this place can open. */
  isEntry: (id: string) => boolean;
  onEntry: (id: string) => void;
  onApp: (target: NavTarget) => void;
  onWeb: (url: string) => void;
  /** The user's key for a setting id. */
  keyLabel: (id: string) => string;
}

function link(label: string, href: string, place: MarkdownPlace): ReactNode {
  if (href.startsWith('app:')) {
    const target = appTarget(href);
    if (!leads(target)) return label;
    return (
      <button type="button" className={styles.jump} data-app-link={href} onClick={() => place.onApp(target)}>
        {label}
      </button>
    );
  }
  const file = /(?:^|\/)([\w-]+)(?:\.en)?\.md(?:#.*)?$/.exec(href)?.[1];
  if (file && place.isEntry(file)) {
    return (
      <button type="button" className={styles.jump} onClick={() => place.onEntry(file)}>
        {label}
      </button>
    );
  }
  const url = webUrlOf(href);
  return url ? webLink(label, url, place) : label;
}

function webLink(label: string, url: string, place: MarkdownPlace): ReactNode {
  return (
    <a
      className={styles.jump}
      href={url}
      onClick={(e) => {
        e.preventDefault();
        place.onWeb(url);
      }}
    >
      {label}
    </a>
  );
}

/** A picture; the website's text can name one that is newer than this build, which is then a link to it. */
function image(alt: string, name: string, place: MarkdownPlace): ReactNode {
  const src = imageUrl(name);
  return src ? <img className={styles.image} src={src} alt={alt} /> : webLink(`${alt} ↗`, imageWebUrl(name), place);
}

function inline(text: string, place: MarkdownPlace): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const [whole, code, bold, label, href, key, struck, alt, picture, soft] = m;
    if (m.index > at) out.push(text.slice(at, m.index));
    at = m.index + whole.length;
    out.push(
      <Fragment key={m.index}>
        {code != null ? (
          <code className={styles.code}>{code.slice(1, -1)}</code>
        ) : bold != null ? (
          <strong>{inline(bold, place)}</strong>
        ) : key != null ? (
          <Kbd>{place.keyLabel(key)}</Kbd>
        ) : picture != null ? (
          image(alt!, picture, place)
        ) : struck != null ? (
          <del>{inline(struck, place)}</del>
        ) : soft != null ? (
          <em>{inline(soft, place)}</em>
        ) : label != null ? (
          link(label, href!, place)
        ) : (
          <br />
        )}
      </Fragment>,
    );
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const { t } = useTranslation(['common', 'features']);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(code))
      .then(
        () => setCopied(true),
        () => toast(t('features:help.codeCopyFailed'), { severity: 'warning' }),
      );
  };
  return (
    <div className={styles.block}>
      <div className={styles.blockHead}>
        <span>{lang}</span>
        <button type="button" onClick={copy}>
          {copied ? t('features:help.codeCopied') : t('actions.copy')}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

type Block =
  /** `level` counts from the text's `##`: 0, 1, 2. */
  | { kind: 'h'; level: 0 | 1 | 2; text: string }
  | { kind: 'rule' }
  | { kind: 'p'; text: string }
  | { kind: 'callout'; tone: 'note' | 'tip' | 'warn'; lines: string[] }
  | { kind: 'ul' | 'ol'; start: number; items: Block[][] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'table'; align: Array<'center' | 'right' | undefined>; head: string[]; rows: string[][] };

function parseCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
}

function isSepRow(line: string): boolean {
  const cells = parseCells(line);
  return cells.length >= 2 && cells.every((c) => /^:?-+:?$/.test(c));
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** The list that starts at `lines[from]`, and the line after it. What stands deeper than an entry's mark belongs to the entry. */
function parseList(lines: readonly string[], from: number): { list: Block; next: number } {
  const [, lead, number] = ENTRY.exec(lines[from]!)!;
  const depth = lead!.length;
  const items: string[][] = [];
  let i = from;
  for (; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line) {
      // A blank line ends the list unless an entry or an entry's own text follows.
      const after = lines.slice(i).find(Boolean);
      const mark = after && ENTRY.exec(after);
      if (!after || (indentOf(after) <= depth && !(mark && mark[1]!.length === depth && !mark[2] === !number))) break;
      items.at(-1)!.push('');
      continue;
    }
    const mark = ENTRY.exec(line);
    if (indentOf(line) > depth) items.at(-1)!.push(line);
    else if (mark && indentOf(line) === depth && !mark[2] === !number) items.push([mark[3]!]);
    else break;
  }
  const blocks = items.map(([first, ...rest]) => {
    const own = Math.min(...rest.filter(Boolean).map(indentOf));
    return parseBlocks([first, ...rest.map((l) => l.slice(own))].join('\n'));
  });
  return { list: { kind: number ? 'ol' : 'ul', start: Number(number ?? 1), items: blocks }, next: i };
}

function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd());
  const out: Block[] = [];
  let i = 0;
  const run = (re: RegExp): string[] => {
    const items: string[] = [];
    for (; i < lines.length && re.test(lines[i]!.trim()); i += 1) items.push(lines[i]!.trim());
    return items;
  };
  while (i < lines.length) {
    const line = lines[i]!.trim();
    if (!line) {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const code: string[] = [];
      for (i += 1; i < lines.length && !FENCE.test(lines[i]!.trim()); i += 1) code.push(lines[i]!);
      i += 1;
      out.push({ kind: 'code', lang: fence[1] ?? '', code: code.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ kind: 'h', level: Math.max(0, heading[1]!.length - 2) as 0 | 1 | 2, text: heading[2]! });
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ kind: 'rule' });
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = run(QUOTE).map((l) => l.replace(QUOTE, '$1').trim());
      const tag = CALLOUT_TAG.exec(quoted[0] ?? '');
      const kind = tag?.[1]!.toUpperCase();
      out.push({
        kind: 'callout',
        tone: kind === 'WARNING' || kind === 'CAUTION' ? 'warn' : kind === 'TIP' ? 'tip' : 'note',
        lines: (tag ? [tag[2]!, ...quoted.slice(1)] : quoted).filter(Boolean),
      });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isSepRow(lines[i + 1]!)) {
      const align = parseCells(lines[i + 1]!).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : undefined));
      i += 2;
      out.push({ kind: 'table', align, head: parseCells(line), rows: run(/\|/).map(parseCells) });
      continue;
    }
    if (ENTRY.test(line)) {
      const { list, next } = parseList(lines, i);
      out.push(list);
      i = next;
      continue;
    }
    i += 1;
    out.push({ kind: 'p', text: [line, ...run(/^(?!```|#{1,4}\s|>|[-*]\s|\d+\.\s)./)].join(' ') });
  }
  return out;
}

const HEADINGS = ['h3', 'h4', 'h5'] as const;

function BlockView({ block: b, place }: { block: Block; place: MarkdownPlace }) {
  switch (b.kind) {
    case 'h': {
      const Heading = HEADINGS[b.level];
      return <Heading>{inline(b.text, place)}</Heading>;
    }
    case 'p':
      return <p>{inline(b.text, place)}</p>;
    case 'rule':
      return <hr />;
    case 'code':
      return <CodeBlock lang={b.lang} code={b.code} />;
    case 'callout':
      return (
        <aside className={styles.callout} data-tone={b.tone}>
          {b.lines.map((line, j) => (
            <p key={j}>{inline(line, place)}</p>
          ))}
        </aside>
      );
    case 'table':
      return (
        <div className={styles.table}>
          <table>
            <thead>
              <tr>{b.head.map((cell, j) => <th key={j} style={{ textAlign: b.align[j] }}>{inline(cell, place)}</th>)}</tr>
            </thead>
            <tbody>
              {b.rows.map((row, r) => (
                <tr key={r}>{row.map((cell, j) => <td key={j} style={{ textAlign: b.align[j] }}>{inline(cell, place)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    default: {
      const List = b.kind;
      return (
        <List {...(b.start > 1 ? { start: b.start } : {})}>
          {b.items.map((blocks, j) => (
            <li key={j}>
              {blocks.map((x, k) => (k === 0 && x.kind === 'p' ? <Fragment key={k}>{inline(x.text, place)}</Fragment> : <BlockView key={k} block={x} place={place} />))}
            </li>
          ))}
        </List>
      );
    }
  }
}

/** Blocks `from` on, each heading with what stands under it as a section, until a heading of `above` or a higher level. */
function sections(blocks: readonly Block[], place: MarkdownPlace, from = 0, above = -1): { views: ReactNode[]; next: number } {
  const views: ReactNode[] = [];
  let i = from;
  while (i < blocks.length) {
    const b = blocks[i]!;
    const view = <BlockView key={i} block={b} place={place} />;
    if (b.kind !== 'h') {
      views.push(view);
      i += 1;
      continue;
    }
    if (b.level <= above) break;
    const under = sections(blocks, place, i + 1, b.level);
    views.push(
      <section key={i} className={styles.section}>
        {view}
        {under.views}
      </section>,
    );
    i = under.next;
  }
  return { views, next: i };
}

/** A docs text: three sizes of heading, paragraphs, nested lists, tables, code, callouts, dividers, bold, italic, struck, `code`,
 *  `{key:…}`, `<br>`, links and the pictures of docs/images. */
export function MarkdownView({ text, place }: { text: string; place: MarkdownPlace }) {
  return (
    <div className={styles.body} data-selectable="">
      {sections(parseBlocks(text), place).views}
    </div>
  );
}
