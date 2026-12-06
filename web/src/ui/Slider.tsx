import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useControlled } from './useControlled';
import styles from './Slider.module.css';

/** 滑条：细槽、更细的填充、38×6 横条把手，默认值处画刻度；方向键走一步、Shift 加方向键走十步，聚焦时滚轮也走一步；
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
  /** 变更 */
  onChange?: (value: number) => void;
}

const frac = (v: number, min: number, max: number) => (max > min ? Math.min(1, Math.max(0, (v - min) / (max - min))) : 0);
const tidy = (v: number) => Number(v.toFixed(6));
/** Keys that move the value, in steps; Shift multiplies them by ten. */
const MOVE: Record<string, number> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 };

export function Slider({ value, min, max, label, step = 1, defaultValue, unit, digits, disabled, onChange }: SliderProps) {
  const [current, setCurrent] = useControlled(value, onChange);
  const [draft, setDraftState] = useState<string | null>(null);
  // The box's text as typed, read by commit: Enter commits and the blur that follows finds nothing left to commit.
  const typed = useRef<string | null>(null);
  const setDraft = (s: string | null) => {
    typed.current = s;
    setDraftState(s);
  };
  const range = useRef<HTMLInputElement>(null);
  const clamp = (v: number) => Math.min(max, Math.max(min, tidy(v)));
  const by = (steps: number) => {
    const next = clamp(current + steps * step);
    if (next !== current) setCurrent(next);
  };
  const latest = useRef(by);
  latest.current = by;

  useEffect(() => {
    if (disabled) setDraft(null);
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

  const commit = () => {
    const text = typed.current;
    if (text === null) return;
    const n = Number(text);
    setDraft(null);
    if (disabled || text.trim() === '' || !Number.isFinite(n)) return;
    setCurrent(clamp(n));
  };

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
      setDraft(e.key);
    }
  };

  const shown = digits == null ? String(current) : current.toFixed(digits);
  const style = { '--fill-n': frac(current, min, max), '--tick-n': defaultValue != null ? frac(defaultValue, min, max) : undefined } as CSSProperties;

  return (
    <div className={styles.slider} data-stub="Slider" data-default={defaultValue} data-disabled={disabled || undefined} style={style}>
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
        {defaultValue != null && <i className={styles.tick} aria-hidden="true" title={`默认 ${defaultValue}${unit ?? ''}`} />}
      </span>
      {draft === null ? (
        <button type="button" className={styles.readout} disabled={disabled} aria-label={`${label}：${shown}${unit ?? ''}，点击输入`} onClick={() => setDraft(String(current))}>
          {shown}
          {unit && <small>{unit}</small>}
        </button>
      ) : (
        <input
          className={styles.edit}
          type="number"
          inputMode="decimal"
          aria-label={`${label}（${min}–${max}）`}
          min={min}
          max={max}
          step="any"
          value={draft}
          autoFocus
          onChange={(e) => setDraft(e.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commit();
              range.current?.focus();
            }
            if (e.key === 'Escape') {
              setDraft(null);
              range.current?.focus();
            }
          }}
        />
      )}
    </div>
  );
}

export const SliderDemos: Array<{ name: string; props: SliderProps }> = [
  { name: 'scale', props: { label: '大小', value: 100, min: 50, max: 200, defaultValue: 100, unit: '%' } },
  { name: 'changed', props: { label: '音量', value: 35, min: 0, max: 100, defaultValue: 70, unit: '%' } },
  { name: 'free', props: { label: '缩放', value: 137, min: 50, max: 200, step: 5, defaultValue: 100, unit: '%' } },
  { name: 'disabled', props: { label: '透明度', value: 80, min: 0, max: 100, step: 5, unit: '%', disabled: true } },
];
