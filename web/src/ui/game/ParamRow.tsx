import type { ReactNode } from 'react';
import styles from './ParamRow.module.css';

/** 检视栏的一行参数（.mg-kv）：28 高的暗格，左边名字，右边值和行尾（锁、色带、控件）；edit 是能改的行，底色亮一级、左边一道白线。 */
export interface ParamRowProps {
  /** 名字 */
  name: ReactNode;
  /** 靠右的值 */
  value?: ReactNode;
  /** 值后面的东西：锁图标、衔接色带、步进器、分段键 */
  end?: ReactNode;
  edit?: boolean;
  'data-param'?: string;
}

export function ParamRow({ name, value, end, edit, ...data }: ParamRowProps) {
  return (
    <div className={styles.row} data-edit={edit || undefined} data-stub="ParamRow" {...data}>
      <span className={styles.name} title={typeof name === 'string' ? name : undefined}>
        {name}
      </span>
      {value != null && <span className={styles.value}>{value}</span>}
      {end != null && <span className={styles.end}>{end}</span>}
    </div>
  );
}
