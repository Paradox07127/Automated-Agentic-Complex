import type { ReactNode } from 'react';
import styles from './SelPlate.module.css';

/** 选中项的说明条（样机 .cr-sel）：56 高深色条，左缘 3 px 来源色（自带黄、导入蓝），名字一行、下面一行灰色小字（来源、开关数、日期），右端操作键。 */
export interface SelPlateProps {
  /** 名字 */
  title: ReactNode;
  /** 名字下的一行小字；放不下时省略号 */
  sub?: ReactNode;
  /** 左缘颜色：own 黄、imported 蓝 */
  source: 'own' | 'imported';
  /** 右端操作（Btn size="sm"） */
  actions?: ReactNode;
}

export function SelPlate({ title, sub, source, actions }: SelPlateProps) {
  return (
    <div className={styles.plate} data-stub="SelPlate" data-depth="" data-source={source}>
      <div className={styles.tx}>
        <b title={typeof title === 'string' ? title : undefined}>{title}</b>
        {sub != null && <small title={typeof sub === 'string' ? sub : undefined}>{sub}</small>}
      </div>
      {actions}
    </div>
  );
}
