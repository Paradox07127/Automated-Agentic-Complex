import { useEffect, useEffectEvent, useState, type CSSProperties, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { parseNumber } from '../../ui/fieldParts';
import type { Note } from './hooks/useNote';
import styles from './DeskPanel.module.css';

export function useAdjustmentKeys(cancel: () => void, apply: () => void) {
  const key = useEffectEvent((e: globalThis.KeyboardEvent) => {
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key === 'Escape') cancel();
    else if (e.key === 'Enter' && !(e.target instanceof Element && e.target.closest('button, input'))) apply();
    else return;
    e.preventDefault();
  });
  useEffect(() => {
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
}

/** A dark row: the label, the control and the reading at the right; `below`, a control that needs the row's whole width, goes on a
 *  second line. */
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
  unit: string;
  /** Decimals shown and kept. */
  digits?: number;
  onCommit: (value: number) => void;
  /** For the panel's note line: a typed text that is no number, or a typed value the box took the limit for. */
  onNote: (note: Note) => void;
}

/** The row's reading as a box to type in; Enter or leaving it takes the value, kept in range; Esc puts the reading back. */
export function ValueBox({ label, value, min, max, unit, digits = 0, onCommit, onNote }: ValueBoxProps) {
  const { t } = useTranslation(['surfaces', 'ui']);
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    const n = parseNumber(draft);
    if (Number.isNaN(n)) {
      onNote({ kind: 'err', text: t('valueBox.notNumber', { label, min: min.toFixed(digits), max: max.toFixed(digits) }) });
      return;
    }
    const typed = Number(n.toFixed(digits));
    const next = clamp(typed, min, max);
    if (next !== value) onCommit(next);
    if (next !== typed) onNote({ kind: 'ok', text: t(next > typed ? 'ui:valueNote.atMin' : 'ui:valueNote.atMax', { label, value: next.toFixed(digits), unit }) });
  };
  // Enter and Esc stay in the box: the page's own Enter and Esc finish or leave the overlay.
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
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
        value={draft ?? value.toFixed(digits)}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onBlur={commit}
        onKeyDown={key}
      />
      <small>{unit}</small>
    </label>
  );
}

export function NoteLine({ note }: { note: Note | null }) {
  return note && (
    <p className={note.kind === 'err' ? styles.err : styles.note} role={note.kind === 'err' ? 'alert' : 'status'}>
      {note.text}
    </p>
  );
}
