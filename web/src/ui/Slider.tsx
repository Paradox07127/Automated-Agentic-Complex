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
  onChange?: (value: number) => void;
}

const frac = (v: number, min: number, max: number) => (max > min ? Math.min(1, Math.max(0, (v - min) / (max - min))) : 0);
/** Keys that move the value, in steps; Shift multiplies them by ten. */
const MOVE: Record<string, number> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 };
/** Pixels of wheel delta in one mouse-wheel notch (Chromium on Windows: 100 px, three lines). */
const WHEEL_NOTCH = 100;
/** A trackpad sends a wheel event every frame; a gap longer than this starts a new turn of the wheel. */
const WHEEL_PAUSE_MS = 100;

export function Slider({ value, min, max, label, step = 1, defaultValue, unit, digits, disabled, disabledReason, onChange }: SliderProps) {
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
  const latest = useRef(by);
  latest.current = by;

  useEffect(() => {
    if (disabled) typeIn.current?.(null);
  }, [disabled]);

  // React's wheel listener is passive: a non-passive one keeps the page from scrolling while the focused slider takes the wheel.
  useEffect(() => {
    const el = range.current;
    if (!el) return;
    let gathered = 0;
    let last = -Infinity;
    const wheel = (e: WheelEvent) => {
      if (document.activeElement !== el || e.deltaY === 0) return;
      e.preventDefault();
      const px = e.deltaY * (e.deltaMode === 1 ? WHEEL_NOTCH / 3 : e.deltaMode === 2 ? WHEEL_NOTCH : 1);
      // A wheel after a pause is a notch (a slow macOS notch is only 4 px) or a swipe's start: one step; then a
      // trackpad's stream of small events takes WHEEL_NOTCH px a step.
      gathered = e.timeStamp - last > WHEEL_PAUSE_MS ? Math.sign(px) * WHEEL_NOTCH : gathered + px;
      last = e.timeStamp;
      const steps = Math.trunc(gathered / WHEEL_NOTCH);
      if (steps === 0) return;
      gathered -= steps * WHEEL_NOTCH;
      latest.current(-steps);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);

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
    <div className={styles.slider} data-stub="Slider" data-default={defaultValue} data-disabled={disabled || undefined} title={disabled ? disabledReason : undefined} style={style}>
      <span className={styles.track}>
        <input
          ref={range}
          type="range"
          className={styles.range}
          aria-label={label}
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
        <i className={styles.knob} data-depth="" aria-hidden="true" />
        {defaultValue != null && <i className={styles.tick} aria-hidden="true" />}
      </span>
      <TypeIn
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
      </TypeIn>
    </div>
  );
}
