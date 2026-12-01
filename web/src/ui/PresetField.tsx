import { useState } from 'react';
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
  const preset = typeof value === 'string' && presets.some((p) => p.value === value);
  const [custom, setCustom] = useState(!preset);
  const [picked, setPicked] = useState(false);
  const shown = custom || !preset;
  return (
    <span className={styles.preset} data-stub="PresetField">
      <GameSeg
        variant="setting"
        label={label}
        value={shown ? CUSTOM : String(value)}
        options={[...presets, { value: CUSTOM, label: '自定义' }]}
        disabled={disabled}
        onChange={(v) => {
          if (v === CUSTOM) {
            setCustom(true);
            setPicked(true);
            if (typeof value !== 'number') onChange?.(null);
            return;
          }
          setCustom(false);
          onChange?.(v);
        }}
      />
      {shown && (
        <NumberField
          label={`${label}（${unit ?? '数值'}）`}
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

const DND = [
  { value: '30', label: '30 分钟' },
  { value: '60', label: '1 小时' },
  { value: 'morning', label: '到明早 7 点' },
];

export const PresetFieldDemos: Array<{ name: string; props: PresetFieldProps }> = [
  { name: 'preset', props: { label: '免打扰时长', presets: DND, value: '60', min: 1, max: 1440, int: true, unit: '分钟' } },
  { name: 'custom', props: { label: '免打扰时长', presets: DND, value: 95, min: 1, max: 1440, int: true, unit: '分钟' } },
];
