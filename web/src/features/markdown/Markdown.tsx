import { Fragment, type ReactNode } from 'react';
import { Formula } from './Formula';
import { type Block, parseBlocks, type Piece, pieces, plain } from './parse';
import styles from './Markdown.module.css';

/** What a text's parts look like and do where it is shown. */
export interface MarkdownLook {
  codeClass: string;
  tableClass: string;
  ruleClass?: string | undefined;
  link: (of: Piece[], href: string) => ReactNode;
  image: (src: string, alt: string) => ReactNode;
  /** A bare address. */
  url: (url: string) => ReactNode;
  /** `{key:id}`. */
  keyCap: (id: string) => ReactNode;
  code: (code: string, lang: string) => ReactNode;
  /** A line break inside a paragraph is a space. */
  joinsLines?: true;
  text: (text: string) => ReactNode;
  heading: (level: 0 | 1 | 2, text: string) => ReactNode;
  quote: (tone: 'note' | 'tip' | 'warn' | null, lines: string[]) => ReactNode;
}

/** `arriving`: a text whose end is still to come. */
export const words = (of: string | readonly Piece[], look: MarkdownLook, arriving = false): ReactNode[] =>
  (typeof of === 'string' ? pieces(of, arriving) : of).map((p, i) => <Fragment key={i}>{word(p, look)}</Fragment>);

function word(p: Piece, look: MarkdownLook): ReactNode {
  if (typeof p === 'string') return p;
  switch (p.mark) {
    case 'code': return <code className={look.codeClass}>{p.text}</code>;
    case 'key': return look.keyCap(p.text);
    case 'url': return look.url(p.text);
    case 'image': return look.image(p.src, p.alt);
    case 'link': return look.link(p.of, p.href);
    case 'math': return <Formula tex={p.text} display={p.display} source={p.source} />;
    case 'br': return <br />;
    default: {
      const Mark = p.mark;
      return <Mark>{words(p.of, look)}</Mark>;
    }
  }
}

const linesOf = (text: string, look: MarkdownLook) => (look.joinsLines ? text.split('\n').map((l) => l.trim()).join(' ') : text);

export function BlockView({ block: b, look }: { block: Block; look: MarkdownLook }): ReactNode {
  switch (b.kind) {
    case 'h': return look.heading(b.level, b.text);
    case 'p': return look.text(linesOf(b.text, look));
    case 'rule': return <hr className={look.ruleClass} />;
    case 'code': return look.code(b.code, b.lang);
    case 'math': return <Formula tex={b.text} display source={b.source} />;
    case 'quote': return look.quote(b.tone, b.lines);
    case 'table': {
      const cells = (row: string[], Cell: 'th' | 'td') => <tr>{row.map((cell, i) => <Cell key={i} style={{ textAlign: b.align[i] }}>{words(cell, look)}</Cell>)}</tr>;
      return (
        <div className={look.tableClass}>
          <table>
            <thead>{cells(b.head, 'th')}</thead>
            <tbody>{b.rows.map((row, i) => <Fragment key={i}>{cells(row, 'td')}</Fragment>)}</tbody>
          </table>
        </div>
      );
    }
    default: {
      const List = b.kind;
      return (
        <List {...(b.start !== 1 && List === 'ol' ? { start: b.start } : {})}>
          {b.items.map(({ done, blocks: [first, ...rest] }, i) => (
            <li key={i}>
              {done !== null && <input type="checkbox" className={styles.task} checked={done} aria-label={first?.kind === 'p' ? plain(pieces(first.text)) : ''} readOnly disabled />}
              {first && (first.kind === 'p' ? words(linesOf(first.text, look), look) : <BlockView block={first} look={look} />)}
              {rest.map((x, j) => <BlockView key={j} block={x} look={look} />)}
            </li>
          ))}
        </List>
      );
    }
  }
}

export const drawn = (text: string, look: MarkdownLook): ReactNode[] => parseBlocks(text).map((b, i) => <BlockView key={i} block={b} look={look} />);
