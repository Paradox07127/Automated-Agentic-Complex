import { useId, useRef, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useCompact } from './compact';
import { useToggleClip } from './fx/ToggleClip';
import styles from './Switch.module.css';

export interface SwitchProps {
  checked: boolean;
  label: string;
  disabled?: boolean;
  disabledReason?: string;
  size?: 'md' | 'sm' | 'xs';
  /** 宽 px，默认 120 */
  width?: number;
  onChange?: (checked: boolean) => void;
}

export function Switch({ checked, label, disabled, disabledReason, size: asked, width, onChange }: SwitchProps) {
  const { t } = useTranslation('ui');
  const compact = useCompact();
  const size = asked ?? (compact ? 'xs' : 'md');
  const reasonId = useId();
  const ref = useRef<HTMLButtonElement>(null);
  useToggleClip(ref, checked);
  const flip = () => {
    if (!disabled) onChange?.(!checked);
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
      aria-checked={checked}
      aria-label={label}
      aria-disabled={disabled || undefined}
      aria-describedby={disabled && disabledReason ? reasonId : undefined}
      title={disabled ? disabledReason : undefined}
      onClick={flip}
      onKeyDown={(e) => {
        // Handle both keys here so a key press flips once in every engine (no synthesized click).
        if (e.key !== ' ' && e.key !== 'Enter') return;
        e.preventDefault();
        if (!e.repeat) flip();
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
