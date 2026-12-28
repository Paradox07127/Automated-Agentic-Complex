import { useEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCompact } from './compact';
import { tidy, TypeIn, type TypeInHandle } from './fieldParts';
import styles from './Slider.module.css';

export interface SliderProps {
  value: number;
  min: number;
  max: number;
  label: string;
  step?: number;
  defaultValue?: number;
  unit?: string;
  /** 读数固定的小数位数；不给则按值原样 */
  digits?: number;
  disabled?: boolean;
  disabledReason?: string;
  /** On end, the most at the top, without its reading. */
  vertical?: boolean;
  onChange?: (value: number) => void;
}

const frac = (v: number, min: number, max: number) => (max > min ? Math.min(1, Math.max(0, (v - min) / (max - min))) : 0);
/** Keys that move the value, in steps; Shift multiplies them by ten. */
const MOVE: Record<string, number> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 };

export function Slider({ value, min, max, label, step = 1, defaultValue, unit, digits, disabled, disabledReason, vertical, onChange }: SliderProps) {
  const { t } = useTranslation('ui');
  const compact = useCompact();
  // The track is 190 px wide, 120 in an SRowCompactScope.
  const width = compact ? 120 : undefined;
  const typeIn = useRef<TypeInHandle>(null);
  const range = useRef<HTMLInputElement>(null);
  const clamp = (v: number) => Math.min(max, Math.max(min, tidy(v)));
  const by = (steps: number) => {
    const next = clamp(value + steps * step);
    if (next !== value) onChange?.(next);
  };

  useEffect(() => {
    if (disabled) typeIn.current?.(null);
  }, [disabled]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const move = MOVE[e.key];
    if (move !== undefined) {
      e.preventDefault();
      by(move * (e.shiftKey ? 10 : 1));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      onChange?.(e.key === 'Home' ? min : max);
    } else if (/^[0-9.-]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      typeIn.current?.(e.key);
    }
  };

  const shown = digits == null ? String(value) : value.toFixed(digits);
  const style = { '--fill-n': frac(value, min, max), '--tick-n': defaultValue != null ? frac(defaultValue, min, max) : undefined, '--track-w': width ? `${width}px` : undefined } as CSSProperties;

  return (
    <div className={styles.slider} data-stub="Slider" data-default={defaultValue} data-disabled={disabled || undefined} data-vertical={vertical || undefined} title={disabled ? disabledReason : undefined} style={style}>
      <span className={styles.track}>
        <input
          ref={range}
          type="range"
          className={styles.range}
          aria-label={label}
          aria-orientation={vertical ? 'vertical' : undefined}
          min={min}
          max={max}
          step={step}
          value={value}
          disabled={disabled}
          aria-valuenow={value}
          aria-valuetext={`${shown}${unit ?? ''}`}
          // The tick under the range takes no pointer, so a title on it never shows.
          aria-description={defaultValue != null ? t('slider.defaultMark', { value: `${defaultValue}${unit ?? ''}` }) : undefined}
          onKeyDown={onKeyDown}
          onChange={(e) => onChange?.(Number(e.currentTarget.value))}
        />
        <i className={styles.bar} aria-hidden="true" />
        <i className={styles.knob} aria-hidden="true" />
        {defaultValue != null && <i className={styles.tick} aria-hidden="true" />}
      </span>
      {!vertical && <TypeIn
        ref={typeIn}
        value={value}
        text={`${shown}${unit ?? ''}`}
        label={label}
        min={min}
        max={max}
        disabled={disabled}
        className={styles.readout}
        editClassName={styles.edit}
        onCommit={(n) => onChange?.(clamp(n))}
        onDone={() => range.current?.focus()}
      >
        {`${shown}${unit ?? ''}`}
      </TypeIn>}
    </div>
  );
}
