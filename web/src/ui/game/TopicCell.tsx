import { forwardRef, type HTMLAttributes, type ReactNode } from 'react';
import styles from './TopicCell.module.css';

/** 话题卡（.g-conv，不带头像）：60 高深灰板加 1 px 白边、右侧淡纹样，标题和一行说明，右端一枚签（「默认」）或时间（灰竖线小字），下面可挂一个未读记号；选中是白框加左上、右下两个角括。按键、右键和角色（role）由用的地方给。 */
export interface TopicCellProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  /** 标题；改名时放输入框 */
  title: ReactNode;
  /** 一行说明或最后一句 */
  sub?: ReactNode;
  /** 右端的签（如黄色「默认」），有它就不显示时间 */
  tag?: ReactNode;
  /** 右端时间 */
  time?: string;
  /** 时间下面的记号（未读） */
  mark?: ReactNode;
  /** 左缘黄条（默认话题） */
  lead?: boolean;
  /** 选中 */
  selected?: boolean;
}

export const TopicCell = forwardRef<HTMLDivElement, TopicCellProps>(function TopicCell({ title, sub, tag, time, mark, lead = false, selected = false, ...rest }, ref) {
  return (
    <div ref={ref} className={styles.card} data-stub="TopicCell" data-selected={selected || undefined} data-lead={lead || undefined} data-theme={selected ? undefined : 'dark'} data-depth="" {...rest}>
      {selected && (
        <>
          <span className={styles.rim} data-g="sel" aria-hidden="true" />
          <span className={styles.corners} data-g="selFrame" aria-hidden="true" />
        </>
      )}
      <span className={styles.tx}>
        {/* A cut title or line shows in full on hover. */}
        <b title={typeof title === 'string' ? title : undefined}>{title}</b>
        {sub != null && sub !== '' && <small title={typeof sub === 'string' ? sub : undefined}>{sub}</small>}
      </span>
      <span className={styles.end}>
        {tag ?? (time != null && <small className={`${styles.time} num`}>{time}</small>)}
        {mark}
      </span>
    </div>
  );
});

/** 话题栏的分组标题：小图标、标题、计数，后面一条到右缘的细线。 */
export function TopicGroup({ icon, title, count }: { icon?: ReactNode; title: string; count?: number }) {
  return (
    <div className={styles.group} data-stub="TopicGroup">
      {icon}
      <span>{title}</span>
      {count != null && <em className="num">{count}</em>}
      <i aria-hidden="true" />
    </div>
  );
}
