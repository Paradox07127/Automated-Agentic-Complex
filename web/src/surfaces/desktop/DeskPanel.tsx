import { useState, type CSSProperties, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import styles from './DeskPanel.module.css';

export const clampTo = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** A dark row: the ◇ lead, then on one line the label, the control and the reading at the right; `below`, a control that
 *  needs the row's whole width, goes on a second line. */
export function DeskRow({ label, value, below, children, ...rest }: { label: string; value?: ReactNode; below?: ReactNode; children?: ReactNode }
  & Omit<HTMLAttributes<HTMLDivElement>, 'children'>) {
  return (
    <div {...rest} className={styles.row}>
      <span className={styles.lead} aria-hidden="true">
        <i />
      </span>
      <div className={styles.main}>
        <div className={styles.line}>
          <span className={styles.t}>{label}</span>
          {children && <div className={styles.ctl}>{children}</div>}
          {value}
        </div>
        {below && <div className={styles.below}>{below}</div>}
      </div>
    </div>
  );
}

interface ValueBoxProps {
  label: string;
  value: number;
  min: number;
  max: number;
  unit?: string;
  /** Decimals shown and kept. */
  digits?: number;
  /** A typed value, kept in `min`–`max`, on Enter or blur. */
  onCommit: (value: number) => void;
}

/** The row's reading as a box to type in; Enter or leaving it takes the value, kept in range; Esc puts the reading back. */
export function ValueBox({ label, value, min, max, unit, digits = 0, onCommit }: ValueBoxProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = value.toFixed(digits);
  const commit = () => {
    const text = draft;
    setDraft(null);
    const n = Number(text);
    if (text === null || text.trim() === '' || !Number.isFinite(n)) return;
    const next = clampTo(Number(n.toFixed(digits)), min, max);
    if (next !== value) onCommit(next);
  };
  // Enter and Esc stay in the box: the page's own Enter and Esc finish or leave the overlay. The shell takes Esc before the page.
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.stopPropagation();
      commit();
    } else if (e.key === 'Escape' && draft !== null) {
      e.stopPropagation();
      setDraft(null);
    }
  };
  const chars = Math.max(String(Math.round(min)).length, String(Math.round(max)).length) + (digits ? digits + 1 : 0);
  return (
    <label className={styles.box} style={{ '--chars': `${chars + 0.5}ch` } as CSSProperties}>
      <input
        role="spinbutton"
        aria-label={label}
        aria-valuenow={value}
        aria-valuemin={min}
        aria-valuemax={max}
        inputMode="decimal"
        autoComplete="off"
        value={draft ?? shown}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onBlur={commit}
        onKeyDown={key}
      />
      {unit && <small>{unit}</small>}
    </label>
  );
}
