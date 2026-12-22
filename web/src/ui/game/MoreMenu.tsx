import { useRef, useState } from 'react';
import { ContextMenu, type MenuItem } from '../Menu';
import { MoreKey } from './MoreKey';

/** 行尾「···」（.g-more）：没有底板的粗体三点（MoreKey 的 bar 款），按下在它下面开菜单；放在深色条（面板头 bar）的右端，跟随所在条的字色和字号。 */
export interface MoreMenuProps {
  /** 读屏名称和菜单名 */
  label: string;
  /** 菜单项 */
  items: MenuItem[];
}

export function MoreMenu({ label, items }: MoreMenuProps) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  /** When the menu last closed, and whether the press on ··· now under way is the one that closed it. */
  const shut = useRef(0);
  const pressClosed = useRef(false);
  return (
    <span data-stub="MoreMenu">
      <MoreKey
        label={label}
        size="bar"
        expanded={at != null}
        // The menu closes on any press outside it, this key's too, before the key sees the press: that press only closes it.
        onPointerDown={() => (pressClosed.current = performance.now() - shut.current < 50)}
        onClick={(e) => {
          // A key's click (detail 0) follows no press, though a press that closed the menu may have ended off the key.
          if (pressClosed.current && e.detail !== 0) return void (pressClosed.current = false);
          const r = e.currentTarget.getBoundingClientRect();
          setAt({ x: r.left, y: r.bottom + 2 });
        }}
      />
      <ContextMenu
        label={label}
        items={items}
        at={at}
        onClose={() => {
          shut.current = performance.now();
          setAt(null);
        }}
      />
    </span>
  );
}
