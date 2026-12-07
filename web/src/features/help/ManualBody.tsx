import type { ReactNode } from 'react';
import { Btn } from '../../ui';
import { manualEntry } from './manual';
import styles from './HelpPanel.module.css';

const INLINE = /\*\*([^*\n]+?)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const BULLET = /^-\s+/;
const NUMBERED = /^\d+\.\s+/;

/** The entry a `[text](x.md)` link names; a link to a page outside the manual names none. */
const linked = (href: string) => {
  const m = /([\w-]+)\.md(?:#.*)?$/.exec(href);
  return m ? manualEntry(m[1]!) : undefined;
};

function inline(text: string, open: (id: string) => void, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const [whole, bold, label, href] = m;
    const k = `${key}-${m.index}`;
    out.push(text.slice(at, m.index));
    at = m.index + whole.length;
    if (bold != null) out.push(<strong key={k}>{bold}</strong>);
    else {
      const to = linked(href!);
      out.push(to ? <Btn key={k} variant="link" onClick={() => open(to.id)}>{label}</Btn> : label);
    }
  }
  out.push(text.slice(at));
  return out;
}

type Kind = 'ul' | 'ol' | 'p';
const kindOf = (line: string): Kind => (BULLET.test(line) ? 'ul' : NUMBERED.test(line) ? 'ol' : 'p');

/** A manual entry's body: paragraphs, **bold**, `- ` and `1. ` lists; a link to another entry opens it through `open`. */
export function ManualBody({ text, open }: { text: string; open: (id: string) => void }) {
  const blocks: Array<{ kind: Kind; lines: string[] }> = [];
  for (const para of text.split(/\n\s*\n/)) {
    let prev: Kind | null = null;
    for (const line of para.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const kind = kindOf(line);
      if (kind === prev) blocks.at(-1)!.lines.push(line);
      else blocks.push({ kind, lines: [line] });
      prev = kind;
    }
  }
  return (
    <div className={styles.body}>
      {blocks.map(({ kind, lines }, i) => {
        if (kind === 'p') return <p key={i}>{inline(lines.join(' '), open, `${i}`)}</p>;
        const List = kind;
        return <List key={i}>{lines.map((l, j) => <li key={j}>{inline(l.replace(kind === 'ul' ? BULLET : NUMBERED, ''), open, `${i}-${j}`)}</li>)}</List>;
      })}
    </div>
  );
}
