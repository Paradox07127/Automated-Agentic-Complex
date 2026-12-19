import type { ReactNode } from 'react';
import styles from './ItemSlot.module.css';

/** 道具格的底（.t-item）：52 方的游戏道具底，中间一个图标，右下角写版本，脚下一道品质色条：没看过黄、看过灰并整格变暗、没通过检查红。可点的格子由页面的按钮包住它。 */
export interface ItemSlotProps {
  /** 中间的图标（28 px） */
  icon: ReactNode;
  /** 右下角的版本，例如 v2；只给眼睛看，读屏名由包住它的按钮写 */
  version: string;
  /** 已经打开过 */
  seen?: boolean;
  /** 检查没通过 */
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
