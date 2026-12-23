import { createContext, useContext, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useExitFade } from '../overlay';
import styles from './ExpandRow.module.css';

/** 可展开行 */
export interface ExpandRowProps {
  children: ReactNode;
  /** 展开体；没有就是一行普通行，不能点开 */
  body?: ReactNode;
  end?: ReactNode;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  onActivate?: () => void;
  tone?: 'fail' | 'run';
  selected?: boolean;
}

/** Set by GameTable: its rows lay their cells on the table's columns. */
export const InTable = createContext(false);

export function ExpandRow({ children, body, end, open = false, onToggle, onActivate, tone, selected }: ExpandRowProps) {
  const bodyId = useId();
  const table = useContext(InTable);
  const expandable = body != null;
  const set = (next: boolean) => {
    if (next !== open) onToggle?.(next);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    const next = e.key === 'Enter' || e.key === ' ' ? !open : e.key === 'ArrowRight' ? true : e.key === 'ArrowLeft' ? false : null;
    if (next == null) return;
    e.preventDefault();
    onActivate?.();
    set(next);
  };
  const content = (
    <>
      <i className={styles.chev} data-none={expandable ? undefined : ''} aria-hidden="true" />
      {table ? children : <span className={styles.cells}>{children}</span>}
    </>
  );
  return (
    <div className={styles.item} data-stub="ExpandRow" data-tone={tone} data-selected={selected || undefined} data-open={(expandable && open) || undefined}>
      <div className={styles.line}>
        {expandable ? (
          <div role="button" tabIndex={0} className={styles.row} aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={() => { onActivate?.(); set(!open); }} onKeyDown={onKeyDown}>
            {content}
          </div>
        ) : (
          <div className={styles.row} onClick={onActivate}>
            {content}
          </div>
        )}
        <span className={styles.end}>{end}</span>
      </div>
      {expandable && open && <Body id={bodyId}>{body}</Body>}
    </div>
  );
}

/** The body opens from 0fr to 1fr; on close a copy shuts back to 0fr before it goes. */
function Body({ id, children }: { id: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useExitFade(ref);
  return (
    <div ref={ref} className={styles.reveal}>
      <div>
        <div id={id} className={styles.body}>
          {children}
        </div>
      </div>
    </div>
  );
}
