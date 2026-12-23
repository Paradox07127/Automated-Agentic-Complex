import type { HTMLAttributes, KeyboardEvent } from 'react';
import styles from './RadioDot.module.css';

export interface RadioDotProps {
  checked: boolean;
  label: string;
  size?: 'md' | 'sm';
  tone?: 'paper';
  disabled?: boolean;
  /** 选中；不给时圆点不进 Tab 顺序，由外层（如表格行）负责点选 */
  onSelect?: () => void;
  /** 在 RadioDotGroup 里：是否是这一组唯一的 Tab 停点（选中的那个，没有选中时第一个）；不给时自己就是停点 */
  tabStop?: boolean;
}

export function RadioDot({ checked, label, size = 'md', tone, disabled, onSelect, tabStop }: RadioDotProps) {
  const pick = () => {
    if (!disabled && !checked) onSelect?.();
  };
  return (
    <button
      type="button"
      role="radio"
      className={styles.dot}
      data-stub="RadioDot"
      data-size={size}
      data-tone={tone}
      aria-checked={checked}
      aria-label={label}
      aria-disabled={disabled || undefined}
      tabIndex={onSelect && tabStop !== false ? 0 : -1}
      onClick={pick}
      onKeyDown={(e) => {
        if (e.key !== ' ') return;
        e.preventDefault();
        pick();
      }}
      onKeyUp={(e) => {
        if (e.key === ' ') e.preventDefault();
      }}
    />
  );
}

const STEP: Readonly<Record<string, 1 | -1>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

interface RadioDotGroupProps extends HTMLAttributes<HTMLSpanElement> {
  label: string;
}

export function RadioDotGroup({ label, children, ...rest }: RadioDotGroupProps) {
  const move = (e: KeyboardEvent<HTMLSpanElement>) => {
    const step = STEP[e.key];
    if (!step) return;
    const dots = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const at = dots.indexOf(e.target as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    if (dots[at]!.getAttribute('aria-disabled') === 'true') return;
    const to = dots[(at + step + dots.length) % dots.length]!;
    to.focus();
    to.click();
  };
  return (
    <span role="radiogroup" aria-label={label} {...rest} onKeyDown={move}>
      {children}
    </span>
  );
}
