import type { ReactNode } from 'react';
import styles from './ConvCard.module.css';

/** 会话卡（.g-conv）：60 高深灰板加 1 px 白边、右侧淡纹样，左 46 px 方头像，名字和一行预览，右端状态（绿竖线小字）或时间；选中是白框加左上、右下两个角括。 */
export interface ConvCardProps {
  /** 名字（话题或对象） */
  title: string;
  /** 一行预览 */
  sub?: ReactNode;
  /** 头像图（游戏头像原件）；没有时是灰块 */
  head?: string | undefined;
  /** 右端状态（「执行中」），绿色竖线小字 */
  state?: string;
  /** 右端时间（没有状态时） */
  time?: string;
  /** 选中 */
  selected?: boolean;
  /** 点击 */
  onPress?: () => void;
}

export function ConvCard({ title, sub, head, state, time, selected = false, onPress }: ConvCardProps) {
  return (
    <div className={styles.card} data-stub="ConvCard" data-selected={selected || undefined} data-depth="">
      <button type="button" aria-pressed={selected} onClick={onPress}>
        <span className={styles.av}>{head && <img src={head} alt="" />}</span>
        <span className={styles.tx}>
          <b>{title}</b>
          {sub != null && <small>{sub}</small>}
        </span>
        {state != null ? <span className={styles.st}>{state}</span> : time != null && <small className={`${styles.time} num`}>{time}</small>}
      </button>
    </div>
  );
}
