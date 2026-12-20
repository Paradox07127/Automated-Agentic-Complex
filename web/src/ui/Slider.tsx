import { useEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCompact } from './compact';
import { TypeIn, type TypeInHandle } from './fieldParts';
import { useControlled } from './useControlled';
import styles from './Slider.module.css';

/** 滑条：4 px 细槽，填充到当前值，38×6 白横条把手骑在当前值上，默认值处画刻度；方向键走一步、Shift 加方向键走十步，聚焦时滚轮也走一步；
 *  右侧读数点开（或在滑条上直接打数字）可输入范围内任意值，不按步长取整。 */
export interface SliderProps {
  /** 当前值 */
  value: number;
  /** 最小值 */
  min: number;
  /** 最大值 */
  max: number;
  /** 读屏名称 */
  label: string;
  /** 步长，默认 1：拖动、方向键和滚轮按它走 */
  step?: number;
  /** 默认值刻度 */
  defaultValue?: number;
  /** 读数单位，例如 % */
  unit?: string;
  /** 读数固定的小数位数；不给则按值原样 */
  digits?: number;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用时说明原因 */
  disabledReason?: string;
  /** 槽的宽度 px，默认 190（SRowCompactScope 里 120） */
  width?: number;
  /** 变更 */
  onChange?: (value: number) => void;
}

const frac = (v: number, min: number, max: number) => (max > min ? Math.min(1, Math.max(0, (v - min) / (max - min))) : 0);
const tidy = (v: number) => Number(v.toFixed(6));
/** Keys that move the value, in steps; Shift multiplies them by ten. */
const MOVE: Record<string, number> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 };

export function Slider({ value, min, max, label, step = 1, defaultValue, unit, digits, disabled, disabledReason, width: asked, onChange }: SliderProps) {
  const { t } = useTranslation('ui');
  const compact = useCompact();
  const width = asked ?? (compact ? 120 : undefined);
  const [current, setCurrent] = useControlled(value, onChange);
  const typeIn = useRef<TypeInHandle>(null);
  const range = useRef<HTMLInputElement>(null);
  const clamp = (v: number) => Math.min(max, Math.max(min, tidy(v)));
  const by = (steps: number) => {
    const next = clamp(current + steps * step);
    if (next !== current) setCurrent(next);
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
    const wheel = (e: WheelEvent) => {
      if (document.activeElement !== el || el.disabled || e.deltaY === 0) return;
      e.preventDefault();
      latest.current(e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    const move = MOVE[e.key];
    if (move !== undefined) {
      e.preventDefault();
      by(move * (e.shiftKey ? 10 : 1));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      setCurrent(e.key === 'Home' ? min : max);
    } else if (/^[0-9.-]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      typeIn.current?.(e.key);
    }
  };

  const shown = digits == null ? String(current) : current.toFixed(digits);
  const style = { '--fill-n': frac(current, min, max), '--tick-n': defaultValue != null ? frac(defaultValue, min, max) : undefined, '--track-w': width ? `${width}px` : undefined } as CSSProperties;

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
          value={current}
          disabled={disabled}
          aria-valuenow={current}
          aria-valuetext={`${shown}${unit ?? ''}`}
          onKeyDown={onKeyDown}
          onChange={(e) => setCurrent(Number(e.currentTarget.value))}
        />
        <i className={styles.bar} aria-hidden="true" />
        <i className={styles.knob} data-depth="" aria-hidden="true" />
        {defaultValue != null && <i className={styles.tick} aria-hidden="true" title={t('slider.defaultMark', { value: `${defaultValue}${unit ?? ''}` })} />}
      </span>
      <TypeIn
        ref={typeIn}
        value={current}
        text={`${shown}${unit ?? ''}`}
        label={label}
        min={min}
        max={max}
        disabled={disabled}
        className={styles.readout}
        editClassName={styles.edit}
        onCommit={(n) => setCurrent(clamp(n))}
        onDone={() => range.current?.focus()}
      >
        {`${shown}${unit ?? ''}`}
      </TypeIn>
    </div>
  );
}
