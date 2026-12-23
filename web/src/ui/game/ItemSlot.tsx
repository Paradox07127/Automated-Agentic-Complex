import type { ReactNode } from 'react';
import styles from './ItemSlot.module.css';

/** 道具格的底（.t-item） */
export interface ItemSlotProps {
  /** 中间的图标（28 px） */
  icon: ReactNode;
  version: string;
  seen?: boolean;
  bad?: boolean;
}

export function ItemSlot({ icon, version, seen, bad }: ItemSlotProps) {
  return (
    <span className={styles.slot} data-stub="ItemSlot" data-seen={seen ? '' : undefined} data-bad={bad ? '' : undefined}>
      {icon}
      <small className="num" data-ver="" aria-hidden="true">
        {version}
      </small>
    </span>
  );
}
