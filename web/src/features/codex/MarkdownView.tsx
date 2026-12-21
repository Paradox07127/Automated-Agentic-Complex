import { Fragment, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { NavTarget } from '../../shell/nav';
import { appTarget, webUrlOf } from './links';
import styles from './MarkdownView.module.css';

const INLINE = /(`[^`\n]+`)|\*\*([^*\n]+?)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|\{key:([\w.]+)\}/g;
const BULLET = /^[-*]\s+/;
const NUMBERED = /^\d+\.\s+/;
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
    return (
      <button type="button" className={styles.jump} data-app-link={href} onClick={() => place.onApp(appTarget(href))}>
        {label}
      </button>
    );
  }
  const file = /(?:^|\/)([\w-]+)\.md(?:#.*)?$/.exec(href)?.[1];
  if (file && place.isEntry(file)) {
    return (
      <button type="button" className={styles.jump} onClick={() => place.onEntry(file)}>
        {label}
      </button>
    );
  }
  const url = webUrlOf(href);
  if (!url) return label;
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

function inline(text: string, place: MarkdownPlace): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const [whole, code, bold, label, href, key] = m;
    if (m.index > at) out.push(text.slice(at, m.index));
    at = m.index + whole.length;
    out.push(
      <Fragment key={m.index}>
        {code != null ? (
          <code className={styles.code}>{code.slice(1, -1)}</code>
        ) : bold != null ? (
          <strong>{inline(bold, place)}</strong>
        ) : key != null ? (
          <kbd className={styles.key}>{place.keyLabel(key)}</kbd>
        ) : (
          link(label!, href!, place)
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
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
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
  | { kind: 'h'; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'callout'; tone: 'note' | 'tip' | 'warn'; lines: string[] }
  | { kind: 'ul' | 'ol'; items: string[] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'table'; head: string[]; rows: string[][] };

function parseCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
}

function isSepRow(line: string): boolean {
  const cells = parseCells(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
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
      out.push({ kind: 'h', text: heading[2]! });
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
      i += 2;
      out.push({ kind: 'table', head: parseCells(line), rows: run(/\|/).map(parseCells) });
      continue;
    }
    if (BULLET.test(line)) {
      out.push({ kind: 'ul', items: run(BULLET).map((l) => l.replace(BULLET, '')) });
      continue;
    }
    if (NUMBERED.test(line)) {
      out.push({ kind: 'ol', items: run(NUMBERED).map((l) => l.replace(NUMBERED, '')) });
      continue;
    }
    i += 1;
    out.push({ kind: 'p', text: [line, ...run(/^(?!```|#{1,4}\s|>|[-*]\s|\d+\.\s)./)].join(' ') });
  }
  return out;
}

/** A docs text: headings, paragraphs, lists, tables, code, callouts, bold, `code`, `{key:…}` and links. */
export function MarkdownView({ text, place }: { text: string; place: MarkdownPlace }) {
  return (
    <div className={styles.body} data-selectable="">
      {parseBlocks(text).map((b, i) => {
        if (b.kind === 'h') return <h3 key={i}>{inline(b.text, place)}</h3>;
        if (b.kind === 'p') return <p key={i}>{inline(b.text, place)}</p>;
        if (b.kind === 'code') return <CodeBlock key={i} lang={b.lang} code={b.code} />;
        if (b.kind === 'callout') {
          return (
            <aside key={i} className={styles.callout} data-tone={b.tone}>
              {b.lines.map((line, j) => (
                <p key={j}>{inline(line, place)}</p>
              ))}
            </aside>
          );
        }
        if (b.kind === 'table') {
          return (
            <div key={i} className={styles.table}>
              <table>
                <thead>
                  <tr>{b.head.map((cell, j) => <th key={j}>{inline(cell, place)}</th>)}</tr>
                </thead>
                <tbody>
                  {b.rows.map((row, r) => (
                    <tr key={r}>{row.map((cell, j) => <td key={j}>{inline(cell, place)}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        const List = b.kind;
        return <List key={i}>{b.items.map((item, j) => <li key={j}>{inline(item, place)}</li>)}</List>;
      })}
    </div>
  );
}
