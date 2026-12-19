import { useRef, type KeyboardEvent } from 'react';
import { Diamond } from './game/Marks';
import { useControlled } from './useControlled';
import styles from './FilterChips.module.css';

/** 一个筛选片；count 不给时不显示计数。 */
export interface FilterChip {
  value: string;
  label: string;
  count?: number;
  /** 已改动：文字后一个小黄菱形，值是它的读屏词 */
  modified?: string;
}

/** 带计数的筛选片：单选或多选；每片都可用 Tab 到达，←→ 也能移动，空格或回车切换。 */
export interface FilterChipsProps {
  /** 读屏名称 */
  label: string;
  /** 各筛选片 */
  options: FilterChip[];
  /** 选中的值；单选时最多一个 */
  value: string[];
  /** 多选，默认单选 */
  multiple?: boolean;
  /** 选择变化 */
  onChange?: (value: string[]) => void;
  /** 每次按下一片都调，已选中的那片也调（跳转用） */
  onPick?: (value: string) => void;
}

export function FilterChips({ label, options, value, multiple, onChange, onPick }: FilterChipsProps) {
  const [picked, setPicked] = useControlled(value, onChange);
  const group = useRef<HTMLDivElement>(null);

  const toggle = (v: string) => {
    onPick?.(v);
    if (!multiple) {
      if (picked[0] !== v) setPicked([v]);
      return;
    }
    setPicked(picked.includes(v) ? picked.filter((p) => p !== v) : options.map((o) => o.value).filter((o) => o === v || picked.includes(o)));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const chips = Array.from(group.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const at = chips.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    chips[(at + (e.key === 'ArrowRight' ? 1 : chips.length - 1)) % chips.length]?.focus();
  };

  return (
    <div ref={group} role="group" aria-label={label} className={styles.chips} data-stub="FilterChips" onKeyDown={onKeyDown}>
      {options.map((o) => (
        <button key={o.value} type="button" className={styles.chip} aria-pressed={picked.includes(o.value)} onClick={() => toggle(o.value)}>
          {o.label}
          {o.count !== undefined && <span className={styles.count}>{o.count}</span>}
          {o.modified && (
            <span className={styles.mod} role="img" aria-label={o.modified} title={o.modified}>
              <Diamond tone="yellow" size={6} />
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
