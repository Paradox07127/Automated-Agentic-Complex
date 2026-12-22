import { useEffect, useRef, type KeyboardEvent } from 'react';
import styles from './RowMenu.module.css';

export interface RowMenuItem {
  label: string;
  onSelect: () => void;
  /** 灰着、点不了；reason 是悬停提示和读屏说明 */
  disabled?: boolean;
  reason?: string;
  /** 不可恢复的操作：红字 */
  danger?: boolean;
}

/** 行尾「···」展开的小菜单（角色 › 设定 .cr-menu）：浅底 13 字，贴在所在行右上、行头下面（行的外层要 position: relative）。
 *  打开时焦点到第一项，↑↓ Home End 换项；Esc、Tab、点菜单和打开它的键以外都关，关后焦点回到打开它的键。 */
export interface RowMenuProps {
  /** 读屏名称 */
  label: string;
  items: RowMenuItem[];
  /** 选了一项或要关 */
  onClose: () => void;
}

export function RowMenu({ label, items, onClose }: RowMenuProps) {
  const box = useRef<HTMLDivElement>(null);
  // The key that opened the menu: pressing it again is its own toggle, and focus goes back to it.
  const opener = useRef<HTMLElement | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    // A rerun (StrictMode) finds focus already on the first item; with nothing focused there is no opener.
    const at = document.activeElement;
    if (at instanceof HTMLElement && at !== document.body && !box.current?.contains(at)) opener.current = at;
    box.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const out = (e: MouseEvent) => {
      const at = e.target as Node;
      if (!box.current?.contains(at) && !opener.current?.contains(at)) close.current();
    };
    document.addEventListener('mousedown', out);
    return () => document.removeEventListener('mousedown', out);
  }, []);
  const back = () => {
    opener.current?.focus();
    onClose();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const keys = [...(box.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const i = keys.indexOf(document.activeElement as HTMLButtonElement);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: keys.length - 1 }[e.key];
    if (to != null) {
      e.preventDefault();
      keys[(to + keys.length) % keys.length]?.focus();
    } else if (e.key === 'Escape') {
      // Closes the menu only: the top bar's Esc, which goes back, skips a handled key.
      e.preventDefault();
      back();
    } else if (e.key === 'Tab') onClose();
  };
  return (
    <div ref={box} className={styles.menu} data-stub="RowMenu" data-theme="light" role="menu" aria-label={label} onKeyDown={onKeyDown}>
      {items.map((it) => (
        <button
          key={it.label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-disabled={it.disabled || undefined}
          aria-description={it.disabled ? it.reason : undefined}
          title={it.disabled ? it.reason : undefined}
          data-danger={it.danger || undefined}
          onClick={() => {
            if (it.disabled) return;
            it.onSelect();
            back();
          }}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}
