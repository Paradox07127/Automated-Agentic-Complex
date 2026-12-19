import styles from './MiniStep.module.css';

/** 行尾的小步进（.mg-step）：20 高的白胶囊，− 数值 +；用在检视栏的权重这类小整数上。 */
export interface MiniStepProps {
  /** 读屏名称：调的是什么 */
  label: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  /** 不能调时悬停说明 */
  disabledReason?: string;
  onChange: (value: number) => void;
}

export function MiniStep({ label, value, min, max, disabled, disabledReason, onChange }: MiniStepProps) {
  return (
    <span className={styles.step} data-stub="MiniStep" role="group" aria-label={label} title={disabled ? disabledReason : undefined}>
      <button type="button" className={styles.key} aria-label={`${label} −`} disabled={disabled || value <= min} onClick={() => onChange(Math.max(min, value - 1))}>
        −
      </button>
      <b aria-live="polite">{value}</b>
      <button type="button" className={styles.key} aria-label={`${label} +`} disabled={disabled || value >= max} onClick={() => onChange(Math.min(max, value + 1))}>
        +
      </button>
    </span>
  );
}
