import type { ReactNode } from 'react';
import styles from './ItemSlot.module.css';

/** 道具格的底（.t-item） */
export interface ItemSlotProps {
  /** 中间的图标（28 px） */
  icon: ReactNode;
  version: string;
  seen?: boolean;
}

export function ItemSlot({ icon, version, seen }: ItemSlotProps) {
  return (
    <span className={styles.slot} data-stub="ItemSlot" data-seen={seen ? '' : undefined}>
      {icon}
      <small className="num" aria-hidden="true">
        {version}
      </small>
    </span>
  );
}
