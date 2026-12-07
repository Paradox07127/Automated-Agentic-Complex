import { useState, type CSSProperties, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import styles from './DeskPanel.module.css';

export const clampTo = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;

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

export interface ValueBoxProps {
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

/** The round shutter key with 拍照 under it; `off` keeps it from shooting and says why on hover. */
export function Shutter({ off, busy, onShoot }: { off: boolean; busy: boolean; onShoot: () => void }) {
  const { t } = useTranslation('surfaces');
  return (
    <button
      type="button"
      className={styles.shut}
      aria-label={t('photo.title')}
      aria-disabled={off || undefined}
      aria-busy={busy || undefined}
      title={off ? t('shared.noCapture') : undefined}
      onClick={onShoot}
    >
      <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" focusable="false">
        <path fill="currentColor" d="M8.5 3h7l1.8 3H22v15H2V6h4.7zM12 8.5a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 0 0 0-9.6zm0 2.3a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z" />
      </svg>
      <span className={styles.lbl} aria-hidden="true">
        {t('photo.title')}
      </span>
    </button>
  );
}

export interface Shot {
  busy: boolean;
  /** The saved file's name. */
  file: string | null;
  error: string | null;
}

const NO_SHOT: Shot = { busy: false, file: null, error: null };

/** A transparent capture of her through `photo.capture`: the last result, `take` and `clear`. */
export function useCapture(off: boolean) {
  const { t } = useTranslation('surfaces');
  const [shot, setShot] = useState<Shot>(NO_SHOT);
  const take = () => {
    if (off || shot.busy) return;
    setShot({ busy: true, file: null, error: null });
    getBridge()
      .photo.capture()
      .then(
        (r) => setShot({ busy: false, file: r.file, error: null }),
        (e: unknown) => setShot({ busy: false, file: null,
          error: t('photo.failed', { reason: codeOf(e) === 'not_implemented' ? t('photo.unsupported') : t('photo.noResponse') }) }),
      );
  };
  return { shot, take, clear: () => setShot(NO_SHOT) };
}
