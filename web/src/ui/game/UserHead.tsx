import { useState } from 'react';
import { Icon } from '../Icon';
import styles from './UserHead.module.css';

/** 用户的头像，铺满所在的位置 */
export interface UserHeadProps {
  /** 图地址；没有或读不出来时画好友图标 */
  src?: string | undefined;
  /** 游戏头像的边缘渐隐，放大一点盖住 */
  soft?: boolean;
  /** 头像框图地址，比头像大一圈 */
  frame?: string | undefined;
  shape?: 'round' | 'square';
}

export function UserHead({ src, soft, frame, shape = 'square' }: UserHeadProps) {
  const [failed, setFailed] = useState<string>();
  const url = src !== failed ? src : undefined;
  return (
    <span className={styles.head} data-stub="UserHead" data-shape={shape} data-empty={url ? undefined : ''}>
      <span className={styles.face} data-soft={soft || undefined}>
        {url ? <img src={url} alt="" draggable={false} onError={() => setFailed(url)} /> : <Icon name="user" size={20} />}
      </span>
      {frame && <img className={styles.frame} src={frame} alt="" draggable={false} />}
    </span>
  );
}
