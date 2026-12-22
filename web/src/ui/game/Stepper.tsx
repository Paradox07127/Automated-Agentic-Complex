import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent as PressEvent, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import { placePopup, usePopupLayer } from '../popup';
import { useControlled } from '../useControlled';
import styles from './Stepper.module.css';

/** More values than this: the value between the arrows opens a list of them all. */
const MENU_OVER = 6;
const LIST_MAX = 260;

/** 步进器 ◀ 值 ▶：下面一排位置刻度（当前黄、默认值上方白刻痕）；值超过 6 个时中间的值点开下拉列表。←→ 换值。给 min / max / step 是数字款：中间的数可以直接输入。 */
export type StepperProps = StepperListProps | StepperNumberProps;

export interface StepperListProps {
  /** 读屏名称 */
  label: string;
  /** 取值，按顺序 */
  options: Array<{ value: string; label: string }>;
  /** 当前值 */
  value: string;
  /** 默认值：刻度上标出，列表里写「默认」 */
  defaultValue?: string;
  disabled?: boolean;
  /** 紧凑款：矮一号、窄一号 */
  compact?: boolean;
  onChange?: (value: string) => void;
}

/** 数字款 ◀ 数 ▶：箭头 ±step（Shift ±big），中间的数可以直接输入（回车或离开时提交），↑↓ 同箭头；超出的值收到 min–max。 */
export interface StepperNumberProps {
  /** 读屏名称；两个箭头是「减少」「增加」 */
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  /** Shift 加箭头一次走多少，默认 step */
  big?: number;
  /** 和包里的不一样：黄框黄字 */
  changed?: boolean;
  disabled?: boolean;
  /** 禁用时悬停说的原因 */
  disabledReason?: string;
  compact?: boolean;
  onChange?: (value: number) => void;
}

function Chev({ left }: { left?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false">
      <path d={left ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} fill="none" stroke="currentColor" strokeWidth="2.6" />
    </svg>
  );
}

export function Stepper(p: StepperNumberProps): ReactElement;
export function Stepper(p: StepperListProps): ReactElement;
export function Stepper(p: StepperProps): ReactElement {
  return 'min' in p ? <NumberStepper {...p} /> : <ListStepper {...p} />;
}

function NumberStepper({ label, value, min, max, step, big = step, changed, disabled, disabledReason, compact, onChange }: StepperNumberProps) {
  const { t } = useTranslation('game');
  const [text, setText] = useState<string | null>(null);
  const put = (v: number) => {
    const next = Math.min(max, Math.max(min, Number((Math.round(v / step) * step).toFixed(0))));
    if (next !== value) onChange?.(next);
  };
  const commit = () => {
    if (text === null) return;
    setText(null);
    // Typed back as it was, the value changes nothing, not even onto the grid.
    if (text === String(value)) return;
    const n = Number(text);
    if (text.trim() !== '' && Number.isFinite(n)) put(n);
  };
  // A typed value can sit off the grid: round toward `dir` so the first step lands on the next grid point that way.
  const by = (dir: number) => (e: PressEvent | KeyboardEvent) => {
    const from = text !== null && text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : value;
    const k = Number(((from + dir * (e.shiftKey ? big : step)) / step).toFixed(6));
    put((dir > 0 ? Math.floor(k) : Math.ceil(k)) * step);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') commit();
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      setText(null);
      by(e.key === 'ArrowUp' ? 1 : -1)(e);
    }
  };
  return (
    <div className={styles.wrap} data-stub="Stepper" data-size={compact ? 'compact' : undefined} data-changed={changed || undefined}>
      <div className={styles.step} data-num="" aria-disabled={disabled || undefined} title={disabled ? disabledReason : undefined}>
        <button type="button" className={styles.ar} tabIndex={-1} aria-label={t('stepper.decrease', { label })} disabled={disabled || value <= min} onClick={by(-1)}>
          <Chev left />
        </button>
        <input
          className={styles.num}
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          step={step}
          aria-label={label}
          value={text ?? String(value)}
          disabled={disabled}
          onChange={(e) => setText(e.currentTarget.value)}
          onBlur={commit}
          onKeyDown={onKey}
        />
        <button type="button" className={styles.ar} tabIndex={-1} aria-label={t('stepper.increase', { label })} disabled={disabled || value >= max} onClick={by(1)}>
          <Chev />
        </button>
      </div>
    </div>
  );
}

function ListStepper({ label, options, value, defaultValue, disabled, compact, onChange }: StepperListProps) {
  const { t } = useTranslation('game');
  const [current, setCurrent] = useControlled(value, onChange);
  const i = options.findIndex((o) => o.value === current);
  const menu = options.length > MENU_OVER;
  const [openState, setOpen] = useState(false);
  const open = menu && openState;
  const [active, setActive] = useState(Math.max(0, i));
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const text = (o: { value: string; label: string } | undefined) => o?.label ?? current;

  const place = useCallback(() => {
    const r = root.current?.getBoundingClientRect();
    const l = list.current;
    if (!r || !l) return null;
    return { ...placePopup(r, r.width, l.scrollHeight, 'left', LIST_MAX), width: r.width };
  }, []);
  const { inline, layer, ready, portal } = usePopupLayer(open, root, place);

  useEffect(() => {
    if (!openState) return;
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!root.current?.contains(t) && !list.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [openState]);

  useEffect(() => {
    if (openState) list.current?.focus();
  }, [openState]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    // Only once placed: before that the list sits at the page's foot, and revealing it would scroll the page.
    if (open && ready) list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [open, ready, active]);

  const go = (k: number) => {
    const o = options[k];
    if (!o || disabled) return;
    if (o.value !== current) setCurrent(o.value);
  };
  const close = (focus: boolean) => {
    setOpen(false);
    if (focus) trigger.current?.focus();
  };
  const show = () => {
    if (disabled) return;
    setActive(Math.max(0, i));
    setOpen(true);
  };

  const onRowKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (list.current?.contains(e.target as Node)) return;
    const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (!by) return;
    e.preventDefault();
    go(i + by);
  };
  const onTriggerKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    show();
  };
  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    const last = options.length - 1;
    const move: Record<string, number> = { ArrowDown: Math.min(last, active + 1), ArrowUp: Math.max(0, active - 1), Home: 0, End: last };
    if (e.key in move) {
      e.preventDefault();
      setActive(move[e.key] ?? active);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      go(active);
      close(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      trigger.current?.focus();
      if (e.shiftKey) e.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div className={styles.wrap} data-stub="Stepper" data-size={compact ? 'compact' : undefined}>
      <div ref={root} role="group" aria-label={label} className={styles.step} data-open={open || undefined} aria-disabled={disabled || undefined} onKeyDown={onRowKey}>
        <button type="button" className={styles.ar} aria-label={t('stepper.prev', { label })} disabled={disabled || i <= 0} onClick={() => go(i - 1)}>
          <Chev left />
        </button>
        <span className={styles.mid}>
          {menu ? (
            <button
              ref={trigger}
              type="button"
              className={styles.val}
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-controls={open ? `${id}-list` : undefined}
              aria-label={t('stepper.value', { label, value: text(options[i]) })}
              disabled={disabled}
              onClick={() => (openState ? close(false) : show())}
              onKeyDown={onTriggerKey}
            >
              <span className={styles.text}>{text(options[i])}</span>
              <i className={styles.caret} aria-hidden="true" />
            </button>
          ) : (
            <span className={styles.val} data-value="">
              <span className={styles.text}>{text(options[i])}</span>
            </span>
          )}
          <span className={styles.pips} aria-hidden="true">
            {options.map((o, k) => (
              <i key={o.value} data-on={k === i || undefined} data-default={o.value === defaultValue || undefined} />
            ))}
          </span>
        </span>
        <button type="button" className={styles.ar} aria-label={t('stepper.next', { label })} disabled={disabled || i < 0 || i >= options.length - 1} onClick={() => go(i + 1)}>
          <Chev />
        </button>
      </div>
      {open &&
        inline !== undefined &&
        portal(
          <ul
            ref={list}
            id={`${id}-list`}
            role="listbox"
            data-overlay=""
            className={styles.list}
            style={inline ? undefined : layer?.place}
            aria-label={label}
            tabIndex={-1}
            aria-activedescendant={`${id}-o${active}`}
            onKeyDown={onListKey}
          >
            {options.map((o, k) => (
              <li
                key={o.value}
                id={`${id}-o${k}`}
                role="option"
                className={styles.opt}
                aria-selected={k === i}
                data-active={k === active || undefined}
                onMouseEnter={() => setActive(k)}
                onClick={() => {
                  go(k);
                  close(true);
                }}
              >
                <span className={styles.ix} aria-hidden="true">
                  {String(k + 1).padStart(2, '0')}
                </span>
                <span className={styles.optLabel}>{o.label}</span>
                {o.value === defaultValue && <span className={styles.dt}>{t('stepper.default')}</span>}
              </li>
            ))}
          </ul>,
        )}
    </div>
  );
}
