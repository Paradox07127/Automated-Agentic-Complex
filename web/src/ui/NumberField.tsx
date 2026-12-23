import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from './Btn';
import { Field, type FieldProps } from './Field';
import { tidy } from './fieldParts';
import styles from './NumberField.module.css';

export interface NumberFieldProps {
  label: string;
  /** 当前值；null 为空（nullable 时读作「不限」） */
  value: number | null;
  min?: number;
  max?: number;
  step?: number;
  int?: boolean;
  /** 清空保存为 null，占位字「不限」 */
  nullable?: boolean;
  prefix?: string;
  unit?: string;
  format?: (value: number) => string;
  snap?: boolean;
  freeInput?: boolean;
  unread?: boolean;
  autoFocus?: boolean;
  size?: FieldProps['size'];
  disabled?: boolean;
  disabledReason?: string;
  onChange?: (value: number | null) => void;
}

/** Typed text as a number; a comma counts only as a thousands separator ("1,000"), anything else is NaN. */
function parse(text: string): number {
  const t = text.trim();
  if (t === '') return NaN;
  if (t.includes(',') && !/^[-+]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(t)) return NaN;
  return Number(t.replace(/,/g, ''));
}

export function NumberField({ label, value, min = -Infinity, max = Infinity, step = 1, int, nullable, prefix, unit, format, snap, freeInput, unread, autoFocus, size, disabled, disabledReason, onChange }: NumberFieldProps) {
  const { t } = useTranslation('ui');
  const shown = value == null && unread ? min : value;
  const [draft, setDraft] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const text = draft ?? (shown == null ? '' : format && !focused ? format(shown) : String(shown));

  const put = (v: number | null) => {
    setDraft(null);
    if (v !== shown) onChange?.(v);
  };
  const clamp = (v: number) => Math.min(max, Math.max(min, int ? Math.round(v) : tidy(v)));
  const commit = () => {
    if (draft === null || disabled) return setDraft(null);
    if (draft.trim() === '') return nullable ? put(null) : setDraft(null);
    const n = parse(draft);
    if (!Number.isFinite(n)) return setDraft(null);
    put(clamp(snap && !freeInput ? Math.round(n / step) * step : n));
  };
  const typed = draft === null ? NaN : parse(draft);
  const cur = Number.isFinite(typed) ? typed : shown;
  const by = (steps: number) => {
    if (disabled) return;
    const from = cur ?? (Number.isFinite(min) ? min : 0);
    // An off-grid value rounds toward the step's direction, so one step lands on the next grid point that way.
    const k = tidy((from + steps * step) / step);
    put(clamp(snap ? (steps > 0 ? Math.floor(k) : Math.ceil(k)) * step : from + steps * step));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const dir = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
    if (dir) {
      e.preventDefault();
      by(dir * (e.shiftKey ? 10 : 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape' && draft !== null) {
      e.stopPropagation();
      setDraft(null);
    }
  };

  const atMin = cur != null && cur <= min;
  const atMax = cur != null && cur >= max;
  return (
    <span className={styles.num} data-stub="NumberField">
      <Field
        label={label}
        size={size}
        value={text}
        role="spinbutton"
        inputMode={int ? 'numeric' : 'decimal'}
        autoComplete="off"
        autoFocus={autoFocus}
        placeholder={nullable ? t('numberField.unlimited') : undefined}
        aria-valuenow={shown ?? undefined}
        aria-valuemin={Number.isFinite(min) ? min : undefined}
        aria-valuemax={Number.isFinite(max) ? max : undefined}
        aria-valuetext={shown == null ? (nullable ? t('numberField.unlimited') : '') : `${prefix ?? ''}${format ? format(shown) : shown}${unit ? ` ${unit}` : ''}`}
        disabled={disabled}
        disabledReason={disabledReason}
        prefix={prefix}
        suffix={
          <>
            {unit}
            {/* A press keeps focus in the box, so − / + step from what was typed rather than saving it first. */}
            <span className={styles.steps} onMouseDown={(e) => e.preventDefault()}>
              <Btn variant="text" size="sm" label={t('numberField.decrease', { label })} tabIndex={-1} disabled={disabled || atMin} onClick={() => by(-1)}>
                −
              </Btn>
              <Btn variant="text" size="sm" label={t('numberField.increase', { label })} tabIndex={-1} disabled={disabled || atMax} onClick={() => by(1)}>
                +
              </Btn>
            </span>
          </>
        }
        onChange={setDraft}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commit();
        }}
        onKeyDown={onKeyDown}
      />
    </span>
  );
}
