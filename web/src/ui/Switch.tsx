import { useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useToggleClip } from './ToggleClip';
import { useControlled } from './useControlled';
import styles from './Switch.module.css';

/** 布尔开关：与 GameSeg setting 同一套画法的圆角灰槽，开 | 关 两半，白旋钮停在选中的一半；role=switch，空格或回车切换。 */
export interface SwitchProps {
  /** 是否打开 */
  checked: boolean;
  /** 读屏名称 */
  label: string;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因，悬停和读屏都能看到 */
  disabledReason?: string;
  /** normal：设置行的 200×34；compact：表单和卡片里的 120×28；row：行内的 120×25（GameSeg 的 row 档） */
  size?: 'normal' | 'compact' | 'row';
  /** 切换 */
  onChange?: (checked: boolean) => void;
}

export function Switch({ checked, label, disabled, disabledReason, size = 'normal', onChange }: SwitchProps) {
  const { t } = useTranslation('ui');
  const [on, setOn] = useControlled(checked, onChange);
  const reasonId = useId();
  const ref = useRef<HTMLButtonElement>(null);
  useToggleClip(ref, on);
  const flip = () => {
    if (!disabled) setOn(!on);
  };
  return (
    <button
      ref={ref}
      type="button"
      role="switch"
      className={styles.sw}
      data-stub="Switch"
      data-size={size}
      aria-checked={on}
      aria-label={label}
      aria-disabled={disabled || undefined}
      aria-describedby={disabled && disabledReason ? reasonId : undefined}
      title={disabled ? disabledReason : undefined}
      onClick={flip}
      onKeyDown={(e) => {
        // Handle both keys here so a key press flips once in every engine (no synthesized click).
        if (e.key !== ' ' && e.key !== 'Enter') return;
        e.preventDefault();
        flip();
      }}
      onKeyUp={(e) => {
        if (e.key === ' ') e.preventDefault();
      }}
    >
      <i className={styles.track} aria-hidden="true" />
      <i className={styles.light} aria-hidden="true" />
      <i className={styles.knob} data-part="knob" data-g="knob" aria-hidden="true" />
      <span className={styles.labels} aria-hidden="true">
        <span className={styles.side} data-t={t('switch.on')} />
        <span className={styles.side} data-t={t('switch.off')} />
      </span>
      {/* Inside the button: a page sizes a switch that is alone in its column, so it has no sibling. */}
      {disabled && disabledReason && (
        <span id={reasonId} hidden>
          {disabledReason}
        </span>
      )}
    </button>
  );
}
