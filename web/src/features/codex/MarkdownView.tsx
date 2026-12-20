import { useState, type ReactNode } from 'react';
import ids from '../../../../protocol/ids.json' with { type: 'json' };
import { codexEntry } from './data';
import styles from './CodexShell.module.css';

const INLINE = /(`[^`\n]+`)|\*\*([^*\n]+?)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const BULLET = /^[-*]\s+/;
const NUMBERED = /^\d+\.\s+/;
const HEADING = /^(#{1,4})\s+(.*)$/;
const FENCE = /^```([a-zA-Z0-9_-]*)\s*$/;

interface MarkdownViewProps {
  text: string;
  onOpenEntry?: (id: string) => void;
  onOpenGuide?: (id: string) => void;
  en?: boolean;
}

function linkedEntry(href: string): string | undefined {
  const m = /([\w-]+)\.md(?:#.*)?$/.exec(href);
  if (!m) return undefined;
  return codexEntry(m[1]!) ? m[1]! : undefined;
}

function externalHref(href: string): string | undefined {
  if (/^https?:\/\//i.test(href)) return href;
  const m = /^(?:\.\.\/)+([\w./-]+\.md(?:#.*)?)$/.exec(href);
  if (m) return `${ids.urls.update_repo}/blob/main/docs/${m[1]}`;
  return undefined;
}

function renderInline(
  text: string,
  keyPrefix: string,
  onOpenEntry?: (id: string) => void,
  onOpenGuide?: (id: string) => void,
): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const [whole, code, bold, label, href] = m;
    const k = `${keyPrefix}-${m.index}`;
    if (m.index! > at) out.push(text.slice(at, m.index));
    at = m.index! + whole.length;
    if (code != null) {
      out.push(
        <code key={k} className={styles.inlineCode}>
          {code.slice(1, -1)}
        </code>,
      );
    } else if (bold != null) {
      out.push(<strong key={k}>{bold}</strong>);
    } else if (label != null && href != null) {
      const entryId = linkedEntry(href);
      if (entryId && onOpenEntry) {
        out.push(
          <button key={k} type="button" className={styles.mdLink} onClick={() => onOpenEntry(entryId)}>
            {label}
          </button>,
        );
      } else if (href.includes('tts-deploy') && onOpenGuide) {
        out.push(
          <button key={k} type="button" className={styles.mdLink} onClick={() => onOpenGuide('tts-deploy')}>
            {label}
          </button>,
        );
      } else if (href.includes('motion-import') && onOpenGuide) {
        out.push(
          <button key={k} type="button" className={styles.mdLink} onClick={() => onOpenGuide('motion-import')}>
            {label}
          </button>,
        );
      } else if (href.includes('browser-extension') && onOpenGuide) {
        out.push(
          <button key={k} type="button" className={styles.mdLink} onClick={() => onOpenGuide('browser-extension')}>
            {label}
          </button>,
        );
      } else {
        const ext = externalHref(href);
        if (ext) {
          out.push(
            <a key={k} className={styles.mdLink} href={ext} target="_blank" rel="noreferrer">
              {label}
            </a>,
          );
        } else {
          out.push(<span key={k}>{label}</span>);
        }
      }
    }
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

function CodeBlock({ lang, code, en }: { lang: string; code: string; en?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };
  return (
    <div className={styles.codeBlock}>
      <div className={styles.codeHead}>
        <span className={styles.codeLang}>{lang ? lang.toUpperCase() : 'CMD'}</span>
        <button type="button" className={styles.copyMini} onClick={copy}>
          {copied ? (en ? 'COPIED' : '已复制') : en ? 'COPY' : '复制'}
        </button>
      </div>
      <pre className={styles.codePre}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

type Block =
  | { kind: 'h'; level: number; text: string }
  | { kind: 'p'; lines: string[] }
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
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(trimmed);
    if (fence) {
      const lang = fence[1] ?? '';
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i]!.trim())) {
        buf.push(lines[i]!);
        i += 1;
      }
      i += 1;
      out.push({ kind: 'code', lang, code: buf.join('\n') });
      continue;
    }
    const heading = HEADING.exec(trimmed);
    if (heading) {
      out.push({ kind: 'h', level: heading[1]!.length, text: heading[2]! });
      i += 1;
      continue;
    }
    if (trimmed.includes('|') && i + 1 < lines.length && isSepRow(lines[i + 1]!)) {
      const head = parseCells(trimmed);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim().includes('|')) {
        rows.push(parseCells(lines[i]!));
        i += 1;
      }
      out.push({ kind: 'table', head, rows });
      continue;
    }
    if (BULLET.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && BULLET.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(BULLET, ''));
        i += 1;
      }
      out.push({ kind: 'ul', items });
      continue;
    }
    if (NUMBERED.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && NUMBERED.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(NUMBERED, ''));
        i += 1;
      }
      out.push({ kind: 'ol', items });
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !FENCE.test(lines[i]!.trim()) &&
      !HEADING.test(lines[i]!.trim()) &&
      !BULLET.test(lines[i]!.trim()) &&
      !NUMBERED.test(lines[i]!.trim())
    ) {
      para.push(lines[i]!.trim());
      i += 1;
    }
    out.push({ kind: 'p', lines: para });
  }
  return out;
}

export function MarkdownView({ text, onOpenEntry, onOpenGuide, en }: MarkdownViewProps) {
  const blocks = parseBlocks(text);
  return (
    <div className={styles.mdBody}>
      {blocks.map((b, i) => {
        if (b.kind === 'h') {
          const Tag = b.level <= 2 ? 'h3' : 'h4';
          return (
            <Tag key={i} className={b.level <= 2 ? styles.mdH2 : styles.mdH3}>
              <span className={styles.mdHMark} aria-hidden="true">
                //
              </span>
              {renderInline(b.text, `h-${i}`, onOpenEntry, onOpenGuide)}
            </Tag>
          );
        }
        if (b.kind === 'code') return <CodeBlock key={i} lang={b.lang} code={b.code} en={en} />;
        if (b.kind === 'ul') {
          return (
            <ul key={i} className={styles.mdList}>
              {b.items.map((item, j) => (
                <li key={j}>{renderInline(item, `ul-${i}-${j}`, onOpenEntry, onOpenGuide)}</li>
              ))}
            </ul>
          );
        }
        if (b.kind === 'ol') {
          return (
            <ol key={i} className={styles.mdListOrdered}>
              {b.items.map((item, j) => (
                <li key={j}>{renderInline(item, `ol-${i}-${j}`, onOpenEntry, onOpenGuide)}</li>
              ))}
            </ol>
          );
        }
        if (b.kind === 'table') {
          return (
            <div key={i} className={styles.mdTableWrap}>
              <table className={styles.mdTable}>
                <thead>
                  <tr>
                    {b.head.map((cell, j) => (
                      <th key={j}>{renderInline(cell, `th-${i}-${j}`, onOpenEntry, onOpenGuide)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((row, r) => (
                    <tr key={r}>
                      {row.map((cell, j) => (
                        <td key={j}>{renderInline(cell, `td-${i}-${r}-${j}`, onOpenEntry, onOpenGuide)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (b.kind === 'p') {
          return (
            <p key={i} className={styles.mdP}>
              {renderInline(b.lines.join(' '), `p-${i}`, onOpenEntry, onOpenGuide)}
            </p>
          );
        }
        return null;
      })}
    </div>
  );
}
