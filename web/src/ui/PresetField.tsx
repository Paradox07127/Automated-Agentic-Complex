import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GameSeg } from './game/GameSeg';
import { NumberField } from './NumberField';
import styles from './PresetField.module.css';

const CUSTOM = '__custom';

export interface PresetFieldProps {
  label: string;
  presets: Array<{ value: string; label: string }>;
  /** 当前值：某个预设的 value，或自定义的数；null 是选了自定义还没填数 */
  value: string | number | null;
  min: number;
  max: number;
  step?: number;
  int?: boolean;
  /** 选中预设时给它的 value，自定义保存时给数；刚点自定义、还没有数时给 null */
  onChange?: (value: string | number | null) => void;
}

export function PresetField({ label, presets, value, min, max, step, int, onChange }: PresetFieldProps) {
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
          label={t('presetField.numberLabel', { label, unit: t('presetField.value') })}
          value={typeof value === 'number' ? value : null}
          min={min}
          max={max}
          step={step}
          int={int}
          autoFocus={picked}
          onChange={(n) => n != null && onChange?.(n)}
        />
      )}
    </span>
  );
}
