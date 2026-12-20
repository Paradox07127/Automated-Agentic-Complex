import { useId, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useCompact } from './compact';
import { useToggleClip } from './ToggleClip';
import { useControlled } from './useControlled';
import styles from './Switch.module.css';

/** 布尔开关：与 GameSeg 同一套画法（游戏的白分段），开 | 关 两半，白块停在选中的一半（开在左）；role=switch，空格或回车切换。 */
export interface SwitchProps {
  /** 是否打开 */
  checked: boolean;
  /** 读屏名称 */
  label: string;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因，悬停和读屏都能看到 */
  disabledReason?: string;
  /** 高：md 25（默认；SRowCompactScope 里默认 xs）/ sm 24 / xs 22，同 GameSeg */
  size?: 'md' | 'sm' | 'xs';
  /** 宽 px，默认 120 */
  width?: number;
  /** 切换 */
  onChange?: (checked: boolean) => void;
}

export function Switch({ checked, label, disabled, disabledReason, size: asked, width, onChange }: SwitchProps) {
  const { t } = useTranslation('ui');
  const compact = useCompact();
  const size = asked ?? (compact ? 'xs' : 'md');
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
      style={width ? ({ '--w': `${width}px` } as CSSProperties) : undefined}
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
      <i className={styles.light} aria-hidden="true" />
      <i className={styles.knob} data-part="knob" data-g="knob" aria-hidden="true" />
      <span className={styles.labels} aria-hidden="true">
        <span className={styles.side} data-side="on" data-t={t('switch.on')} />
        <span className={styles.side} data-side="off" data-t={t('switch.off')} />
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
