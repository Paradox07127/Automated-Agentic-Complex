import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from './Btn';
import { Field } from './Field';
import styles from './NumberField.module.css';

/** 数字框：Field 的白胶囊，单位写在框内，末端 − / +；可输入范围内任意值，超出夹到边上，不是数字的回到原值；
 *  方向键走一步、Shift 加方向键走十步；`nullable` 的行清空即「不限」。失焦或回车时保存。 */
export interface NumberFieldProps {
  /** 读屏名称 */
  label: string;
  /** 当前值；null 为空（nullable 时读作「不限」） */
  value: number | null;
  /** 下限，默认不限 */
  min?: number;
  /** 上限，默认不限 */
  max?: number;
  /** − / + 和方向键的步长，默认 1 */
  step?: number;
  /** 只收整数 */
  int?: boolean;
  /** 清空保存为 null，占位字「不限」 */
  nullable?: boolean;
  /** 框内文字前，如 $ */
  prefix?: string;
  /** 框内文字后的单位，如 分钟 */
  unit?: string;
  /** 高 32 / 24，默认 md */
  size?: 'md' | 'sm';
  /** 打开时聚焦输入（「自定义」刚选中时） */
  autoFocus?: boolean;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因，框下写 */
  disabledReason?: string;
  /** 保存 */
  onChange?: (value: number | null) => void;
}

const tidy = (v: number) => Number(v.toFixed(6));

export function NumberField({ label, value, min = -Infinity, max = Infinity, step = 1, int, nullable, prefix, unit, size = 'md', autoFocus, disabled, disabledReason, onChange }: NumberFieldProps) {
  const { t } = useTranslation('ui');
  const [inner, setInner] = useState(value);
  const [prev, setPrev] = useState(value);
  if (!Object.is(prev, value)) {
    setPrev(value);
    setInner(value);
  }
  const shown = onChange ? value : inner;
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? (shown == null ? '' : String(shown));

  const put = (v: number | null) => {
    setDraft(null);
    if (Object.is(v, shown)) return;
    setInner(v);
    onChange?.(v);
  };
  const clamp = (v: number) => Math.min(max, Math.max(min, int ? Math.round(v) : tidy(v)));
  const commit = () => {
    if (draft === null || disabled) return setDraft(null);
    const t = draft.trim().replace(/,/g, '');
    if (t === '') return nullable ? put(null) : setDraft(null);
    const n = Number(t);
    if (!Number.isFinite(n)) return setDraft(null);
    put(clamp(n));
  };
  const by = (steps: number) => {
    if (disabled) return;
    const from = draft !== null && Number.isFinite(Number(draft)) && draft.trim() !== '' ? Number(draft) : (shown ?? (Number.isFinite(min) ? min : 0));
    put(clamp(from + steps * step));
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

  const atMin = shown != null && shown <= min;
  const atMax = shown != null && shown >= max;
  return (
    <span className={styles.num} data-stub="NumberField" data-size={size}>
      <Field
        label={label}
        value={text}
        size={size}
        role="spinbutton"
        inputMode={int ? 'numeric' : 'decimal'}
        autoComplete="off"
        autoFocus={autoFocus}
        placeholder={nullable ? t('numberField.unlimited') : undefined}
        aria-valuenow={shown ?? undefined}
        aria-valuemin={Number.isFinite(min) ? min : undefined}
        aria-valuemax={Number.isFinite(max) ? max : undefined}
        aria-valuetext={shown == null ? (nullable ? t('numberField.unlimited') : '') : `${prefix ?? ''}${shown}${unit ? ` ${unit}` : ''}`}
        disabled={disabled}
        disabledReason={disabledReason}
        prefix={prefix}
        suffix={
          <>
            {unit}
            <span className={styles.steps}>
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
        onBlur={commit}
        onKeyDown={onKeyDown}
      />
    </span>
  );
}
