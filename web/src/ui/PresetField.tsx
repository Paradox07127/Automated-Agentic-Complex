import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GameSeg } from './game/GameSeg';
import { NumberField } from './NumberField';
import styles from './PresetField.module.css';

const CUSTOM = '__custom';

/** 预设 + 自定义：常用值一排胶囊，最后一格「自定义」，选中后旁边出数字框，输入范围内任意值。 */
export interface PresetFieldProps {
  /** 读屏名称 */
  label: string;
  /** 常用值 */
  presets: Array<{ value: string; label: string }>;
  /** 当前值：某个预设的 value，或自定义的数；null 是选了自定义还没填数 */
  value: string | number | null;
  /** 自定义数的下限 */
  min: number;
  /** 自定义数的上限 */
  max: number;
  /** 自定义数的步长，默认 1 */
  step?: number;
  /** 自定义数的单位，如 分钟 */
  unit?: string;
  /** 自定义只收整数 */
  int?: boolean;
  /** 禁用 */
  disabled?: boolean;
  /** 选中预设时给它的 value，自定义保存时给数；刚点自定义、还没有数时给 null */
  onChange?: (value: string | number | null) => void;
}

export function PresetField({ label, presets, value, min, max, step, unit, int, disabled, onChange }: PresetFieldProps) {
  const { t } = useTranslation('ui');
  const preset = typeof value === 'string' && presets.some((p) => p.value === value);
  const [custom, setCustom] = useState(!preset);
  const [picked, setPicked] = useState(false);
  // A preset set from outside (撤销, 恢复默认) folds 自定义 away, so a number coming back later does not pull focus; a number saved from the box keeps it.
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    if (preset) {
      setCustom(false);
      setPicked(false);
    }
  }
  const shown = custom || !preset;
  return (
    <span className={styles.preset} data-stub="PresetField">
      <GameSeg
        label={label}
        width="auto"
        value={shown ? CUSTOM : String(value)}
        options={[...presets, { value: CUSTOM, label: t('presetField.custom') }]}
        disabled={disabled}
        onChange={(v) => {
          if (v === CUSTOM) {
            setCustom(true);
            setPicked(true);
            if (typeof value !== 'number') onChange?.(null);
            return;
          }
          setCustom(false);
          setPicked(false);
          onChange?.(v);
        }}
      />
      {shown && (
        <NumberField
          label={t('presetField.numberLabel', { label, unit: unit ?? t('presetField.value') })}
          value={typeof value === 'number' ? value : null}
          min={min}
          max={max}
          step={step}
          int={int}
          unit={unit}
          autoFocus={picked}
          disabled={disabled}
          onChange={(n) => n != null && onChange?.(n)}
        />
      )}
    </span>
  );
}
