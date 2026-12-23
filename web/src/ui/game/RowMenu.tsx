import { useEffect, useRef, type KeyboardEvent } from 'react';
import styles from './RowMenu.module.css';

export interface RowMenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  reason?: string;
  danger?: boolean;
}

/** ↑↓ Home End move focus between the buttons of the menu the key was pressed in. */
export function stepMenu(e: KeyboardEvent<HTMLElement>) {
  const keys = [...e.currentTarget.querySelectorAll('button')];
  const i = keys.indexOf(document.activeElement as HTMLButtonElement);
  const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: keys.length - 1 }[e.key];
  if (to == null) return;
  e.preventDefault();
  keys[(to + keys.length) % keys.length]?.focus();
}

/** 行尾「···」展开的小菜单（角色 › 设定 .cr-menu） */
export interface RowMenuProps {
  label: string;
  items: RowMenuItem[];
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
    stepMenu(e);
    if (e.key === 'Escape') {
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
