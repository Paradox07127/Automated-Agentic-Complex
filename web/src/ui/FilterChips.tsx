import { useRef, type KeyboardEvent } from 'react';
import styles from './FilterChips.module.css';

interface FilterChip {
  value: string;
  label: string;
  count?: number;
}

export interface FilterChipsProps {
  label: string;
  options: FilterChip[];
  value: string[];
  onChange?: (value: string[]) => void;
  onPick?: (value: string) => void;
  /** paper：浅底面板上的分区小胶囊（.cr-chips），当前那片深底白字 */
  look?: 'chip' | 'paper';
}

export function FilterChips({ label, options, value, onChange, onPick, look = 'chip' }: FilterChipsProps) {
  const group = useRef<HTMLDivElement>(null);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const chips = Array.from(group.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const at = chips.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    chips[(at + (e.key === 'ArrowRight' ? 1 : chips.length - 1)) % chips.length]!.focus();
  };

  return (
    <div ref={group} role="group" aria-label={label} className={styles.chips} data-stub="FilterChips" data-look={look} onKeyDown={onKeyDown}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={styles[look]}
          aria-pressed={value.includes(o.value)}
          onClick={() => {
            onPick?.(o.value);
            if (value[0] !== o.value) onChange?.([o.value]);
          }}
        >
          {o.label}
          {o.count !== undefined && <span className={styles.count}>{o.count}</span>}
        </button>
      ))}
    </div>
  );
}
