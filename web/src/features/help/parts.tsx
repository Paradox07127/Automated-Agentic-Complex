// The pieces the 公告 window's tabs share: the list's strips and folding rows, and the paper.
import { useRef, useState, type ReactNode } from 'react';
import { pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { gameClips } from '../../design/gameClips.generated';
import { Btn, delayClip, useGameClip } from '../../ui';
import type { MarkdownPlace } from '../codex/MarkdownView';
import type { CodexEntry } from '../codex/types';
import styles from './HelpPanel.module.css';

/** What the window gives its tabs. */
export interface HelpActions extends MarkdownPlace {
  /** Closes the window, then runs `then`. */
  leave: (then: () => void) => void;
}

const STAGGER_MS = 25;
/** A title longer than this is set smaller, on up to three lines. */
const LONG_TITLE = 20;

interface StripProps {
  /** Its place in the list; each strip comes in a little after the one above. */
  index: number;
  on: boolean;
  /** Above and below the slash. */
  top: string;
  bottom: string;
  /** A time of day above the slash: smaller figures. */
  clock?: boolean;
  title: string;
  fresh?: boolean;
  onPick: () => void;
}

export function Strip({ index, on, top, bottom, clock, title, fresh, onPick }: StripProps) {
  const root = useRef<HTMLDivElement>(null);
  const [clip] = useState(() => delayClip(gameClips.mailCellIn, Math.min(index, 12) * STAGGER_MS));
  useGameClip(clip, root, { autoplay: true });
  return (
    <div ref={root} className={styles.cell} data-on={on || undefined} data-g="cell">
      <button type="button" className={styles.strip} data-strip="" aria-current={on || undefined} title={title} onClick={onPick}>
        <span className={styles.lead} data-clock={clock || undefined}>
          <span>{top}</span>
          <span>{bottom}</span>
        </span>
        <b className={styles.name} data-long={title.length > LONG_TITLE || undefined}>
          <span>{title}</span>
        </b>
      </button>
      {fresh && (
        <i className={styles.fresh} data-new="">
          NEW
        </i>
      )}
    </div>
  );
}

export function GroupRow({ label, count, open, onToggle }: { label: string; count: number; open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={styles.group} aria-expanded={open} onClick={onToggle}>
      <span>{label}</span>
      <em>{count}</em>
    </button>
  );
}

/** A title's words before its colon. */
const shortTitle = (title: string): string => title.split(/[：:]/)[0]!;

/** Manual entries as numbered strips. */
export function EntryStrips({ entries, current, onPick }: { entries: readonly CodexEntry[]; current: string | undefined; onPick: (id: string) => void }) {
  return entries.map((e, i) => (
    <Strip key={e.id} index={i} on={e.id === current} top={pad2(i + 1)} bottom={`/ ${pad2(entries.length)}`} title={shortTitle(e.title)} onPick={() => onPick(e.id)} />
  ));
}

interface PaperProps {
  title: string;
  /** At the title bar's right end. */
  state?: ReactNode;
  /** Between the title bar and the text. */
  banner?: ReactNode;
  foot?: ReactNode;
  children: ReactNode;
}

/** The sheet at the right; give it a `key` per article, so each one comes in from the start. */
export function Paper({ title, state, banner, foot, children }: PaperProps) {
  const root = useRef<HTMLElement>(null);
  useGameClip(gameClips.mailContentIn, root, { autoplay: true });
  return (
    <article ref={root} className={styles.sheet}>
      <header className={styles.title} data-g="head">
        <h2>{title}</h2>
        {state}
      </header>
      {banner && <div data-g="detail">{banner}</div>}
      <div className={styles.text} data-g="detail" data-scroll="" role="region" aria-label={title} tabIndex={0}>
        {children}
      </div>
      {foot && (
        <footer className={styles.foot} data-g="action">
          {foot}
        </footer>
      )}
    </article>
  );
}

/** A capsule of the paper's foot; `main` is the white one. */
export function FootKey({ main, onClick, children }: { main?: boolean; onClick: () => void; children: string }) {
  return (
    <Btn size="deck" variant={main ? 'ghost' : 'secondary'} go onClick={onClick}>
      {children}
    </Btn>
  );
}
