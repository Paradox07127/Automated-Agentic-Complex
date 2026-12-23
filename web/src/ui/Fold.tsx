import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useCompact } from './compact';
import { InfoTip } from './InfoTip';
import { useExitFade } from './overlay';
import { SecHead, type SecHeadProps } from './SecHead';
import styles from './Fold.module.css';

export interface FoldProps {
  /** 给了就按「页面 + id」把开合记在 sessionStorage（本次运行内有效）；受控时不记 */
  id?: string;
  label: string;
  count?: number | string;
  info?: string;
  /** 受控：给了就按它开合，不再读写 sessionStorage */
  open?: boolean;
  onToggle?: (open: boolean) => void;
  rule?: boolean;
  summary?: ReactNode;
  defaultOpen?: boolean;
  autoOpen?: boolean;
  rows?: number;
  right?: ReactNode;
  variant?: 'row' | 'head';
  head?: Pick<SecHeadProps, 'no'>;
  children: ReactNode;
}

/** Most rows a fold shows without a toggle (the game's MissionHudCtrl folds only what does not fit). */
const FLAT_ROWS = 3;
const KEY = 'ef.fold:';

/** The page a fold belongs to: the hash route (main window) or the document (desktop surfaces). */
const pageKey = () => (location.hash.replace(/^#/, '').split('?')[0] || location.pathname) + ':';

export function Fold({ id, label, count, info, open: given, onToggle, rule = true, summary, defaultOpen = false, autoOpen = false, rows, right, variant = 'row', head, children }: FoldProps) {
  const controlled = given !== undefined;
  const compact = useCompact();
  const [own, setOpen] = useState(() => {
    if (controlled) return false;
    const kept = id ? sessionStorage.getItem(KEY + pageKey() + id) : null;
    return autoOpen || (kept == null ? defaultOpen : kept === '1');
  });
  const open = controlled ? given : own;
  const [wasAuto, setWasAuto] = useState(autoOpen);
  // Opened for a row being landed on: at its full height at once, so the scroll to that row ends on it.
  const [atOnce, setAtOnce] = useState(autoOpen);
  if (wasAuto !== autoOpen) {
    setWasAuto(autoOpen);
    if (autoOpen && !own) {
      setOpen(true);
      setAtOnce(true);
    }
  }
  const bodyId = useId();
  const flat = rows != null && rows <= FLAT_ROWS;
  const set = (next: boolean) => {
    if (next === open) return;
    setAtOnce(false);
    if (!controlled) {
      if (id) sessionStorage.setItem(KEY + pageKey() + id, next ? '1' : '0');
      setOpen(next);
    }
    onToggle?.(next);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const next = e.key === 'ArrowRight' ? true : e.key === 'ArrowLeft' ? false : null;
    if (next == null) return;
    e.preventDefault();
    set(next);
  };
  const shown = flat || open;
  const chev = (
    <svg className={styles.chev} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
  const toggle = flat
    ? undefined
    : { open, bodyId, chev, summary: open ? undefined : summary, onToggle: () => set(!open), onKeyDown };

  if (variant === 'head')
    return (
      <section className={styles.sec} data-stub="Fold" data-variant="head" data-open={shown || undefined} aria-label={label}>
        <SecHead title={label} count={count} info={info} right={right} {...head} fold={toggle} rule={rule} />
        {shown && (
          <Reveal id={bodyId} atOnce={atOnce} className={styles.secBody}>
            {children}
          </Reveal>
        )}
      </section>
    );

  const inner = (
    <>
      <span className={styles.label} title={right != null ? label : undefined}>
        {label}
      </span>
      {count != null && <span className={`${styles.count} num`}>{count}</span>}
      {!shown && summary != null && (
        <span className={styles.summary} title={typeof summary === 'string' ? summary : undefined}>
          {summary}
        </span>
      )}
      {!flat && <i className={styles.caret} aria-hidden="true" />}
    </>
  );
  return (
    <div className={styles.fold} data-stub="Fold" data-open={shown || undefined} data-right={right != null || undefined} data-info={info != null || undefined} data-compact={compact || undefined}>
      <div className={styles.line}>
        {toggle ? (
          <button type="button" className={styles.head} aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={toggle.onToggle} onKeyDown={onKeyDown}>
            {inner}
          </button>
        ) : (
          <span className={styles.head} data-flat="">
            {inner}
          </span>
        )}
        {/* A button cannot sit inside the toggle, so the ⓘ follows it. */}
        {info != null && <InfoTip>{info}</InfoTip>}
        {right != null && (
          // The row stays dark on a light page, except the compact one.
          <span className={styles.right} data-theme={compact ? undefined : 'dark'}>
            {right}
          </span>
        )}
      </div>
      {shown && (
        <Reveal id={bodyId} atOnce={atOnce} className={styles.body}>
          {children}
        </Reveal>
      )}
    </div>
  );
}

/** A body that opens from 0fr to 1fr; on close a copy shuts back to 0fr before it goes. */
export function Reveal({ id, atOnce, className, children }: { id: string; atOnce?: boolean; className: string | undefined; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useExitFade(ref);
  return (
    <div ref={ref} className={styles.reveal} data-at-once={atOnce || undefined}>
      <div>
        <div id={id} className={className}>
          {children}
        </div>
      </div>
    </div>
  );
}
