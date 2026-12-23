import { useRef, useState } from 'react';
import { ContextMenu, type MenuItem } from '../Menu';
import { MoreKey, type MoreKeyProps } from './MoreKey';

/** 行尾「···」（.g-more） */
export interface MoreMenuProps {
  label: string;
  items: MenuItem[];
  /** The key's own name; the menu's without it. */
  keyLabel?: string;
  size?: MoreKeyProps['size'];
}

export function MoreMenu({ label, items, keyLabel = label, size = 'bar' }: MoreMenuProps) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  /** When the menu last closed, and whether the press on ··· now under way is the one that closed it. */
  const shut = useRef(0);
  const pressClosed = useRef(false);
  return (
    <span data-stub="MoreMenu">
      <MoreKey
        label={keyLabel}
        size={size}
        expanded={at != null}
        // The menu closes on any press outside it, this key's too, before the key sees the press: that press only closes it.
        onPointerDown={() => (pressClosed.current = performance.now() - shut.current < 50)}
        onClick={(e) => {
          // A key's click (detail 0) follows no press, though a press that closed the menu may have ended off the key.
          if (pressClosed.current && e.detail !== 0) return void (pressClosed.current = false);
          const r = e.currentTarget.getBoundingClientRect();
          setAt({ x: r.right, y: r.bottom + 2 });
        }}
      />
      <ContextMenu
        label={label}
        items={items}
        at={at}
        end
        onClose={() => {
          shut.current = performance.now();
          setAt(null);
        }}
      />
    </span>
  );
}
