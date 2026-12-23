import { useState, type KeyboardEvent, type MouseEvent as PressEvent } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './Stepper.module.css';

/** How far Shift and an arrow go on a number. */
const BIG = 10;

/** 步进器 ◀ 数 ▶ */
export interface StepperProps {
  label: string;
  value: number;
  min: number;
  max: number;
  changed?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onChange: (value: number) => void;
}

function Chev({ left }: { left?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false">
      <path d={left ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} fill="none" stroke="currentColor" strokeWidth="2.6" />
    </svg>
  );
}

export function Stepper({ label, value, min, max, changed, disabled, disabledReason, onChange }: StepperProps) {
  const { t } = useTranslation('game');
  const [text, setText] = useState<string | null>(null);
  const put = (v: number) => {
    const next = Math.min(max, Math.max(min, Math.round(v)));
    if (next !== value) onChange(next);
  };
  const commit = () => {
    if (text === null) return;
    setText(null);
    // Typed back as it was, the value changes nothing.
    if (text && text !== String(value)) put(Number(text));
  };
  // A typed value can have a fraction: the first step lands on the next whole number that way.
  const by = (dir: number) => (e: PressEvent | KeyboardEvent) => {
    const to = (text ? Number(text) : value) + dir * (e.shiftKey ? BIG : 1);
    put(dir > 0 ? Math.floor(to) : Math.ceil(to));
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') commit();
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      setText(null);
      by(e.key === 'ArrowUp' ? 1 : -1)(e);
    }
  };
  return (
    <div className={styles.wrap} data-stub="Stepper" data-changed={changed || undefined}>
      <div className={styles.step} aria-disabled={disabled || undefined} title={disabled ? disabledReason : undefined}>
        <button type="button" className={styles.ar} tabIndex={-1} aria-label={t('stepper.decrease', { label })} disabled={disabled || value <= min} onClick={by(-1)}>
          <Chev left />
        </button>
        <input
          className={styles.num}
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          aria-label={label}
          value={text ?? String(value)}
          disabled={disabled}
          onChange={(e) => setText(e.currentTarget.value)}
          onBlur={commit}
          onKeyDown={onKey}
        />
        <button type="button" className={styles.ar} tabIndex={-1} aria-label={t('stepper.increase', { label })} disabled={disabled || value >= max} onClick={by(1)}>
          <Chev />
        </button>
      </div>
    </div>
  );
}
