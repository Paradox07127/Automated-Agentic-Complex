import { useState, type KeyboardEvent, type MouseEvent as PressEvent, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { placePopup } from '../popup';
import { useListbox } from '../useListbox';
import styles from './Stepper.module.css';

/** More values than this: the value between the arrows opens a list of them all. */
const MENU_OVER = 6;
const LIST_MAX = 260;
const place = (r: DOMRect, list: HTMLElement) => ({ ...placePopup(r, r.width, list.scrollHeight, 'left', LIST_MAX), width: r.width });
/** How far Shift and an arrow go on a number. */
const BIG = 10;

/** 步进器 ◀ 值 ▶ */
export type StepperProps = StepperListProps | StepperNumberProps;

export interface StepperListProps {
  label: string;
  options: Array<{ value: string; label: string }>;
  value: string;
  defaultValue?: string;
  disabled?: boolean;
  compact?: boolean;
  onChange: (value: string) => void;
}

/** 数字款 ◀ 数 ▶ */
export interface StepperNumberProps {
  label: string;
  value: number;
  min: number;
  max: number;
  changed?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  compact?: boolean;
  onChange: (value: number) => void;
}

function Chev({ left }: { left?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false">
      <path d={left ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} fill="none" stroke="currentColor" strokeWidth="2.6" />
    </svg>
  );
}

export function Stepper(p: StepperNumberProps): ReactElement;
export function Stepper(p: StepperListProps): ReactElement;
export function Stepper(p: StepperProps): ReactElement {
  return 'min' in p ? <NumberStepper {...p} /> : <ListStepper {...p} />;
}

function NumberStepper({ label, value, min, max, changed, disabled, disabledReason, compact, onChange }: StepperNumberProps) {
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
    <div className={styles.wrap} data-stub="Stepper" data-size={compact ? 'compact' : undefined} data-changed={changed || undefined}>
      <div className={styles.step} data-num="" aria-disabled={disabled || undefined} title={disabled ? disabledReason : undefined}>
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

function ListStepper({ label, options, value: current, defaultValue, disabled, compact, onChange }: StepperListProps) {
  const { t } = useTranslation('game');
  const i = options.findIndex((o) => o.value === current);
  const menu = options.length > MENU_OVER;
  const text = (o: { value: string; label: string } | undefined) => o?.label ?? current;

  const go = (k: number) => {
    const o = options[k];
    if (!o || disabled) return;
    if (o.value !== current) onChange(o.value);
  };
  const { open, root, list, trigger, box, row } = useListbox({
    count: options.length,
    selected: Math.max(0, i),
    disabled: disabled || !menu,
    place,
    choose: (k) => {
      go(k);
      return true;
    },
  });

  const onRowKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (list.current?.contains(e.target as Node)) return;
    const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (!by) return;
    e.preventDefault();
    go(i + by);
  };
  return (
    <div className={styles.wrap} data-stub="Stepper" data-size={compact ? 'compact' : undefined}>
      <div ref={root} role="group" aria-label={label} className={styles.step} data-open={open || undefined} aria-disabled={disabled || undefined} onKeyDown={onRowKey}>
        <button type="button" className={styles.ar} aria-label={t('stepper.prev', { label })} disabled={disabled || i <= 0} onClick={() => go(i - 1)}>
          <Chev left />
        </button>
        <span className={styles.mid}>
          {menu ? (
            <button
              {...trigger}
              type="button"
              className={styles.val}
              aria-label={t('stepper.value', { label, value: text(options[i]) })}
            >
              <span className={styles.text}>{text(options[i])}</span>
              <i className={styles.caret} aria-hidden="true" />
            </button>
          ) : (
            <span className={styles.val} data-value="">
              <span className={styles.text}>{text(options[i])}</span>
            </span>
          )}
          <span className={styles.pips} aria-hidden="true">
            {options.map((o, k) => (
              <i key={o.value} data-on={k === i || undefined} data-default={o.value === defaultValue || undefined} />
            ))}
          </span>
        </span>
        <button type="button" className={styles.ar} aria-label={t('stepper.next', { label })} disabled={disabled || i < 0 || i >= options.length - 1} onClick={() => go(i + 1)}>
          <Chev />
        </button>
      </div>
      {open &&
        createPortal(
          <ul {...box} className={styles.list} aria-label={label}>
            {options.map((o, k) => (
              <li key={o.value} {...row(k)} className={styles.opt} aria-selected={k === i}>
                <span className={styles.ix} aria-hidden="true">
                  {String(k + 1).padStart(2, '0')}
                </span>
                <span className={styles.optLabel}>{o.label}</span>
                {o.value === defaultValue && <span className={styles.dt}>{t('stepper.default')}</span>}
              </li>
            ))}
          </ul>,
          document.body,
        )}
    </div>
  );
}
