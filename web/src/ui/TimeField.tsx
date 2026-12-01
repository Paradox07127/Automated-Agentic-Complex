import { useCallback, useEffect, useId, useRef, useState, type ClipboardEvent, type FocusEvent, type KeyboardEvent, type RefObject } from 'react';
import { Btn } from './Btn';
import { useExitFade } from './overlay';
import { placePopup, usePopupLayer } from './popup';
import fieldStyles from './Field.module.css';
import styles from './TimeField.module.css';

/** 时刻的精度：`hour` 只有「时」段（后端只收整点），`minute` 时、分两段。 */
export type TimePrecision = 'hour' | 'minute';

type Part = 'h' | 'm';
type Parts = { h: number | null; m: number | null };

const pad = (n: number | null) => (n == null ? '--' : String(n).padStart(2, '0'));
const LIMIT: Record<Part, number> = { h: 23, m: 59 };
/** A first digit above this cannot start a two-digit value: the part is complete. */
const FIRST_MAX: Record<Part, number> = { h: 2, m: 5 };
const split = (v: number | null): Parts => (v == null ? { h: null, m: null } : { h: Math.floor(v / 60), m: v % 60 });

/** `7`, `0730`, `7:30` (also `7.30`, `7：30`) as minutes after midnight; null for no time, or for minutes on an hour-only row. */
export function parseTime(text: string, precision: TimePrecision = 'minute'): number | null {
  const t = text.trim();
  const m = /^(\d{1,2})(?:[:：.](\d{1,2}))?$/.exec(t) ?? /^(\d{1,2})(\d{2})$/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  if (h > 23 || min > 59 || (precision === 'hour' && min !== 0)) return null;
  return h * 60 + min;
}

/** `HH:MM` of minutes after midnight. */
export const timeText = (v: number) => `${pad(Math.floor(v / 60))}:${pad(v % 60)}`;

/** Mounted after the open picker so `useExitFade` sees it from its first frame. */
function ExitFade({ of }: { of: RefObject<HTMLElement | null> }) {
  useExitFade(of);
  return null;
}

/** 时刻：时、分两段，可直接键入（「7」「0730」「7:30」都认），方向键（Shift 走十）和滚轮逐段调，▾ 打开时、分两列挑选；
 *  失焦、回车或挑完时保存。 */
export interface TimeFieldProps {
  /** 读屏名称 */
  label: string;
  /** 当前时刻，0 点起的分钟数；null 为未填 */
  value: number | null;
  /** hour：只有「时」段；默认 minute */
  precision?: TimePrecision;
  /** 不可选的时刻（如时段的另一端），分钟数 */
  exclude?: number;
  /** 强制展开（演示、截图） */
  open?: boolean;
  /** 禁用 */
  disabled?: boolean;
  /** 保存，0 点起的分钟数 */
  onChange?: (value: number) => void;
}

export function TimeField({ label, value, precision = 'minute', exclude, open: forced, disabled, onChange }: TimeFieldProps) {
  const minute = precision === 'minute';
  const [draft, setDraft] = useState<Parts | null>(null);
  const parts = draft ?? split(value);
  const [openState, setOpen] = useState(false);
  const open = !!forced || openState;
  const typed = useRef('');
  const root = useRef<HTMLSpanElement>(null);
  const box = useRef<HTMLSpanElement>(null);
  const seg = { h: useRef<HTMLSpanElement>(null), m: useRef<HTMLSpanElement>(null) };
  const pop = useRef<HTMLDivElement>(null);
  const hourList = useRef<HTMLUListElement>(null);
  const id = useId();

  const place = useCallback(() => {
    const b = box.current;
    const p = pop.current;
    return b && p ? placePopup(b.getBoundingClientRect(), p.offsetWidth, p.scrollHeight, 'left') : null;
  }, []);
  const { inline, layer, portal } = usePopupLayer(open, root, place);

  /** Saves `next` when it is a whole time and differs; either way the field shows the saved value again. */
  const commit = (next: Parts = parts) => {
    setDraft(null);
    typed.current = '';
    if (disabled || next.h == null) return;
    const v = next.h * 60 + (minute ? (next.m ?? 0) : 0);
    if (v !== value && v !== exclude) onChange?.(v);
  };
  const close = (save: boolean, next?: Parts) => {
    setOpen(false);
    if (save) commit(next);
    else {
      setDraft(null);
      typed.current = '';
    }
  };

  const bump = (part: Part, by: number) => {
    const n = LIMIT[part] + 1;
    const from = parts[part] ?? 0;
    typed.current = '';
    setDraft({ ...parts, [part]: (((from + by) % n) + n) % n });
  };
  const latest = useRef(bump);
  latest.current = bump;

  // React's wheel listener is passive: a non-passive one keeps the page still while a focused part takes the wheel.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      const part = (['h', 'm'] as const).find((p) => document.activeElement === seg[p].current && e.target === seg[p].current);
      if (!part || e.deltaY === 0) return;
      e.preventDefault();
      latest.current(part, e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      setDraft(null);
    }
  }, [disabled]);

  useEffect(() => {
    if (!openState || forced) return;
    hourList.current?.focus();
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!root.current?.contains(t) && !pop.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [openState, forced]);

  useEffect(() => {
    if (!open) return;
    for (const sel of pop.current?.querySelectorAll('[aria-selected="true"]') ?? []) sel.scrollIntoView?.({ block: 'center' });
  }, [open, parts.h, parts.m]);

  /** Focus leaving the field and its picker saves what was typed. */
  const leave = (e: FocusEvent) => {
    const to = e.relatedTarget as Node | null;
    if (to && (root.current?.contains(to) || pop.current?.contains(to))) return;
    setOpen(false);
    if (draft !== null) commit();
  };

  const type = (part: Part, d: string) => {
    let s = typed.current + d;
    if (Number(s) > LIMIT[part]) s = d;
    const n = Number(s);
    const next = { ...parts, [part]: n };
    const done = s.length === 2 || n > FIRST_MAX[part];
    typed.current = done ? '' : s;
    setDraft(next);
    if (done && part === 'h' && minute) seg.m.current?.focus();
  };

  const onPartKey = (part: Part) => (e: KeyboardEvent<HTMLSpanElement>) => {
    if (disabled) return;
    const k = e.key;
    let handled = true;
    if (k === 'ArrowUp' || k === 'ArrowDown') bump(part, (k === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1));
    else if (k === 'Home' || k === 'End') setDraft({ ...parts, [part]: k === 'Home' ? 0 : LIMIT[part] });
    else if (/^[0-9]$/.test(k)) type(part, k);
    else if ((k === ':' || k === '：' || k === '.' || k === 'ArrowRight') && part === 'h' && minute) {
      typed.current = '';
      seg.m.current?.focus();
    } else if (k === 'ArrowLeft' && part === 'm') seg.h.current?.focus();
    else if (k === 'Enter') close(true);
    else if (k === 'Escape' && (open || draft !== null)) {
      e.stopPropagation();
      close(false);
    } else handled = false;
    if (handled) e.preventDefault();
  };

  const onPaste = (e: ClipboardEvent) => {
    e.preventDefault();
    const v = parseTime(e.clipboardData.getData('text'), precision);
    typed.current = '';
    if (v !== null) setDraft(split(v));
  };

  const part = (p: Part) => (
    <span
      ref={seg[p]}
      role="spinbutton"
      tabIndex={disabled ? -1 : 0}
      className={styles.seg}
      data-part={p}
      aria-label={`${label} ${p === 'h' ? '时' : '分'}`}
      aria-valuenow={parts[p] ?? undefined}
      aria-valuemin={0}
      aria-valuemax={LIMIT[p]}
      aria-valuetext={parts[p] == null ? '未填' : `${pad(parts[p])} ${p === 'h' ? '时' : '分'}`}
      aria-disabled={disabled || undefined}
      onFocus={() => {
        typed.current = '';
      }}
      onKeyDown={onPartKey(p)}
      onPaste={onPaste}
    >
      {pad(parts[p])}
    </span>
  );

  const hours = Array.from({ length: 24 }, (_, h) => h).filter((h) => minute || exclude === undefined || h * 60 !== exclude);
  const listKey = (p: Part, values: number[]) => (e: KeyboardEvent<HTMLUListElement>) => {
    const at = Math.max(0, values.indexOf(parts[p] ?? values[0]!));
    const move: Record<string, number> = { ArrowDown: Math.min(values.length - 1, at + 1), ArrowUp: Math.max(0, at - 1), Home: 0, End: values.length - 1 };
    if (e.key in move) {
      e.preventDefault();
      setDraft({ ...parts, [p]: values[move[e.key]!]! });
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      close(true);
      seg[p].current?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(false);
      seg.h.current?.focus();
    }
  };
  const column = (p: Part, values: number[], ref?: RefObject<HTMLUListElement | null>) => (
    <ul
      ref={ref}
      role="listbox"
      tabIndex={0}
      className={styles.col}
      data-part={p}
      aria-label={`${label} ${p === 'h' ? '时' : '分'}`}
      aria-activedescendant={parts[p] == null ? undefined : `${id}-${p}${parts[p]}`}
      onKeyDown={listKey(p, values)}
    >
      {values.map((n) => (
        <li
          key={n}
          id={`${id}-${p}${n}`}
          role="option"
          className={styles.opt}
          aria-selected={parts[p] === n}
          onClick={() => {
            const next = { ...parts, [p]: n };
            if (p === 'm' || !minute) {
              close(true, next);
              seg.h.current?.focus();
            } else setDraft(next);
          }}
        >
          {minute ? pad(n) : `${pad(n)}:00`}
        </li>
      ))}
    </ul>
  );

  return (
    <span ref={root} className={styles.time} data-stub="TimeField" data-precision={precision} data-disabled={disabled || undefined} role="group" aria-label={label} onBlur={leave}>
      <span ref={box} className={`${fieldStyles.box} ${styles.box}`}>
        {part('h')}
        <span className={styles.colon} aria-hidden="true">
          :
        </span>
        {minute ? (
          part('m')
        ) : (
          <span className={styles.fixed} aria-hidden="true">
            00
          </span>
        )}
        <Btn variant="text" size="sm" dense label={`选择${label}`} aria-haspopup="dialog" aria-expanded={open} disabled={disabled} onClick={() => (openState ? close(true) : setOpen(true))}>
          <span className={styles.tri} data-open={open || undefined} aria-hidden="true" />
        </Btn>
      </span>
      {open && inline !== undefined && portal(
        <div
          ref={pop}
          role="dialog"
          aria-label={`选择${label}`}
          data-overlay=""
          className={styles.pop}
          data-theme={inline ? undefined : layer?.theme}
          style={inline ? undefined : layer?.place}
        >
          {column('h', hours, hourList)}
          {minute && column('m', Array.from({ length: 60 }, (_, m) => m))}
        </div>,
      )}
      {open && inline !== undefined && <ExitFade of={pop} />}
    </span>
  );
}

export const TimeFieldDemos: Array<{ name: string; props: TimeFieldProps }> = [
  { name: 'minute', props: { label: '时间', value: 18 * 60 + 30 } },
  { name: 'hour', props: { label: '简报生成时间', value: 9 * 60, precision: 'hour' } },
  { name: 'empty', props: { label: '时间', value: null } },
  { name: 'open', props: { label: '时间', value: 7 * 60 + 30, open: true } },
  { name: 'disabled', props: { label: '简报生成时间', value: 9 * 60, precision: 'hour', disabled: true } },
];
