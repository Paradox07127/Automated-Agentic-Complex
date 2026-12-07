import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import styles from './Empty.module.css';

/** 空状态：一行原因加一个动作；写原因和下一步，不写「暂无数据」。 */
export interface EmptyProps {
  /** 原因 */
  title: string;
  /** 补充，接在原因后面，同一行 */
  desc?: ReactNode;
  /** 行首小图标，默认 grid */
  icon?: IconName;
  /** 下一步：只放一个按钮 */
  action?: ReactNode;
  /** md：页面或整栏的空态（斜纹框）；compact：卡里、面板里的小空态，无框，补充另起一行 */
  size?: 'md' | 'compact';
  /** 列表里的一行：靠左、无框，原因、补充、动作排成一行；只在给了 icon 时画图标 */
  inline?: boolean;
}

export function Empty({ title, desc, icon, action, size = 'md', inline }: EmptyProps) {
  const mark = icon ?? (inline ? undefined : 'grid');
  return (
    <div className={styles.empty} data-stub="Empty" data-icon={mark} data-size={size} data-inline={inline || undefined} role="status">
      <p className={styles.line}>
        {mark && <Icon name={mark} size={16} />}
        <span className={styles.title}>{title}</span>
        {desc && <span className={styles.desc}>{desc}</span>}
      </p>
      {action && <div className={styles.action}>{action}</div>}
    </div>
  );
}
