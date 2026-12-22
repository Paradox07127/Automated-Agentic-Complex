import { useRef, type KeyboardEvent } from 'react';
import styles from './JumpChips.module.css';

/** 一排分区小胶囊（角色面板的 .cr-chips）：点一片跳到那一组；当前那片深色、其余浅灰半透明；最近的 data-theme 为 dark 时同 FilterChips：深灰胶囊，当前那片黄色。每片都能 Tab 到达，←→ 移动。 */
export interface JumpChipsProps {
  /** 读屏名称 */
  label: string;
  options: Array<{ value: string; label: string }>;
  /** 当前那片；null 时都不亮 */
  value: string | null;
  /** 每次按下一片都调，已亮的那片也调（再跳一次） */
  onPick: (value: string) => void;
}

export function JumpChips({ label, options, value, onPick }: JumpChipsProps) {
  const group = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const chips = [...(group.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const at = chips.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    chips[(at + (e.key === 'ArrowRight' ? 1 : chips.length - 1)) % chips.length]?.focus();
  };
  return (
    <div ref={group} role="group" aria-label={label} className={styles.chips} data-stub="JumpChips" onKeyDown={onKeyDown}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onPick(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}
