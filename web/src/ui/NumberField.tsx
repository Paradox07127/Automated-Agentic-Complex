import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from './Btn';
import { Field, type FieldProps } from './Field';
import { parseNumber, tidy, useValueNote } from './fieldParts';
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
  /** What `format` writes beyond a plain number, read back; null for other text. */
  parse?: (text: string) => number | null;
  snap?: boolean;
  freeInput?: boolean;
  unread?: boolean;
  autoFocus?: boolean;
  size?: FieldProps['size'];
  disabled?: boolean;
  disabledReason?: string;
  onChange?: (value: number | null) => void;
}

export function NumberField({ label, value, min = -Infinity, max = Infinity, step = 1, int, nullable, prefix, unit, format, parse, snap, freeInput, unread, autoFocus, size, disabled, disabledReason, onChange }: NumberFieldProps) {
  const { t } = useTranslation('ui');
  const shown = value == null && unread ? min : value;
  const [draft, setDraft] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [note, tell] = useValueNote({ label, min, max, unit });
  const text = draft ?? (shown == null ? '' : format && !focused ? format(shown) : String(shown));

  const read = (text: string) => (shown != null && text.trim() === format?.(shown) ? shown : (parse?.(text) ?? parseNumber(text)));
  const put = (v: number | null) => {
    setDraft(null);
    if (v !== shown) onChange?.(v);
  };
  const clamp = (v: number) => Math.min(max, Math.max(min, int ? Math.round(v) : tidy(v)));
  const commit = () => {
    if (draft === null || disabled) return setDraft(null);
    if (draft.trim() === '') return nullable ? put(null) : setDraft(null);
    const n = read(draft);
    tell(n);
    if (Number.isNaN(n)) return setDraft(null);
    put(n === shown ? n : clamp(snap && !freeInput ? Math.round(n / step) * step : n));
  };
  const typed = draft === null ? NaN : read(draft);
  const cur = Number.isNaN(typed) ? shown : typed;
  const by = (steps: number) => {
    if (disabled) return;
    if (cur == null && Number.isFinite(min) && steps > 0) return put(clamp(min));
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
      {note}
    </span>
  );
}
